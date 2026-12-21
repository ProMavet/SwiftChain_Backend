import { Types, SortOrder } from 'mongoose';
import { Asset, validateAsset } from './currencyService';
import httpStatus from 'http-status-codes';
import Delivery, { IDelivery, DeliveryStatus, ILocation, IPackage } from '../models/Delivery';
import Escrow, { EscrowStatus } from '../models/Escrow';
import { AppError } from '../utils/AppError';
import logger from '../config/logger';
import { deliveryRepository } from '../repositories/DeliveryRepository';
import env from '../config/env';
import { notificationService } from './notificationService';
import { webhookService } from './webhookService';
import { proofOfDeliveryService } from './proofOfDeliveryService';
import { completionProofService, CompletionVerification } from './completionProofService';
import { auditService } from './auditService';
import { UserRole } from '../interfaces/IUser';
import { deliveryEventRepository } from '../repositories/DeliveryEventRepository';
import {
  DeliveryMilestone,
  IDeliveryEvent,
  IMilestoneActor,
  MILESTONE_BY_STATUS,
} from '../models/DeliveryEvent';
import { emitDeliveryStatusUpdated } from '../sockets/connectionHandler';

/** Describes the milestone being raised for a delivery that has just committed a status change. */
export interface MilestoneInput {
  name: DeliveryMilestone;
  /** Status the delivery left; `null` for the initial `created` milestone. */
  fromStatus: DeliveryStatus | null;
  payload?: Record<string, unknown>;
}

/** Authenticated caller asking to read a delivery's milestone log. */
export interface MilestoneRequester {
  id: string;
  role: string;
}

/** Caller asking for a status transition; `role` gates the completion override. */
export interface StatusTransitionActor extends IMilestoneActor {
  role?: string;
}

export interface UpdateStatusOptions {
  /**
   * Explicit admin/enterprise override reason for completing without a
   * verified on-chain handoff proof (issue #381). Requires an
   * admin/enterprise actor; stamped on the delivery and audit-logged.
   */
  overrideReason?: string;
}

/** Delivery detail payload: the delivery plus its completion verification. */
export type DeliveryDetail = Record<string, unknown> & {
  completionVerification: CompletionVerification;
};

/** Roles allowed to override the completion proof gate (issue #381). */
const COMPLETION_OVERRIDE_ROLES: readonly string[] = [UserRole.ADMIN, UserRole.ENTERPRISE];

export interface CreateDeliveryInput {
  trackingNumber: string;
  customer: {
    name: string;
    phone: string;
    email?: string;
  };
  pickup: ILocation;
  dropoff: ILocation;
  package: IPackage;
  deliveryFee: number;
  deliveryFeeAsset?: Asset;
  escrowAmount: number;
  escrowAsset?: Asset;
  notes?: string;
  /**
   * Optional override of the escrow funding deadline. When omitted and an
   * escrow amount is configured, `fundBy` defaults to creation time +
   * `ESCROW_FUNDING_WINDOW_SECONDS` (issue #247).
   */
  fundBy?: Date;
}

export interface UpdateDeliveryInput {
  // NOTE: no `status` here on purpose (issue #381). Status only changes
  // through `updateStatus` — the state machine with the completion
  // proof gate. `update()` rejects a runtime `status` field outright.
  driver?: string;
  estimatedDistance?: number;
  estimatedDuration?: number;
  stellarTransactionId?: string;
  notes?: string;
}

export interface AssignDriverInput {
  /** MongoDB `_id` of the delivery to assign a driver to. */
  deliveryId: string;
  /** The driver identifier to assign. */
  driverId: string;
}

/**
 * Filter for the delivery list endpoint. The whitelisted fields are supplied
 * by the shared query middleware; the service only normalises them.
 */
export type DeliveryFilter = {
  filter?: Record<string, unknown>;
  page?: number;
  limit?: number;
  sort?: Record<string, SortOrder>;
};

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Legal delivery status transitions.
 *
 * Encoded as a map rather than checked inline so the state machine is
 * inspectable in one place and covered directly by tests. Terminal states map
 * to an empty list: nothing follows a completed or cancelled delivery.
 */
const ALLOWED_TRANSITIONS: Record<DeliveryStatus, readonly DeliveryStatus[]> = {
  [DeliveryStatus.PENDING]: [
    DeliveryStatus.FUNDED,
    DeliveryStatus.ASSIGNED,
    DeliveryStatus.CANCELLED,
  ],
  [DeliveryStatus.FUNDED]: [DeliveryStatus.ASSIGNED, DeliveryStatus.CANCELLED],
  [DeliveryStatus.ASSIGNED]: [DeliveryStatus.IN_PROGRESS, DeliveryStatus.CANCELLED],
  [DeliveryStatus.IN_PROGRESS]: [DeliveryStatus.COMPLETED, DeliveryStatus.CANCELLED],
  [DeliveryStatus.COMPLETED]: [],
  [DeliveryStatus.CANCELLED]: [],
};

export class DeliveryService {
  /**
   * Record a delivery milestone and fan it out to every consumer.
   *
   * Call this only AFTER the status change has committed. It never throws:
   * the event is appended to the ordered `DeliveryEvent` log (gapless `seq`
   * per delivery), then consumers run in a fixed order —
   * notification -> webhook -> socket broadcast — each isolated so a failing
   * consumer is logged and cannot roll back or fail the transition.
   *
   * @returns The persisted event, or `null` if it could not be recorded.
   */
  async emitMilestone(
    delivery: IDelivery,
    event: MilestoneInput,
    actor: IMilestoneActor,
  ): Promise<IDeliveryEvent | null> {
    const deliveryId = String(delivery._id);
    const toStatus = delivery.status;

    let record: IDeliveryEvent | null = null;
    try {
      record = await deliveryEventRepository.append({
        delivery: deliveryId,
        event: event.name,
        fromStatus: event.fromStatus,
        toStatus,
        payload: event.payload,
        actor,
      });
    } catch (error) {
      logger.error(
        `[DeliveryService] Failed to record milestone '${event.name}' for delivery=${deliveryId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }

    await this.runConsumer('notification', deliveryId, () =>
      notificationService.notifyDeliveryTransition(delivery, toStatus),
    );
    await this.runConsumer('webhook', deliveryId, () =>
      webhookService.dispatchDeliveryEvent(delivery, toStatus),
    );
    await this.runConsumer('socket', deliveryId, async () => {
      emitDeliveryStatusUpdated(deliveryId, {
        contractId: delivery.contractId,
        deliveryId,
        status: toStatus,
        event: event.name,
        seq: record?.seq,
        occurredAt: (record?.occurredAt ?? new Date()).toISOString(),
      });
    });

    return record;
  }

  /**
   * List a delivery's milestone events, oldest first (by `seq`).
   * Only the delivery's participants (sender/customer account, assigned
   * driver) and admins may read it.
   */
  async listMilestones(
    deliveryId: string,
    requester: MilestoneRequester,
    page = 1,
    limit = 50,
  ): Promise<PaginatedResult<IDeliveryEvent>> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    const delivery = await deliveryRepository.findById(deliveryId);
    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }

    const isAdmin = requester.role === 'admin';
    const participants = [
      delivery.userId,
      delivery.driverId,
      delivery.sender ? String(delivery.sender) : undefined,
    ];
    const isParticipant = participants.some((id) => id !== undefined && id === requester.id);

    if (!isAdmin && !isParticipant) {
      throw new AppError(
        "You are not allowed to view this delivery's events.",
        httpStatus.FORBIDDEN,
      );
    }

    return deliveryEventRepository.listByDelivery(deliveryId, page, limit);
  }

  /** Run one fan-out consumer; failures are logged, never propagated. */
  private async runConsumer(
    consumer: 'notification' | 'webhook' | 'socket',
    deliveryId: string,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      logger.error(
        `[DeliveryService] Milestone ${consumer} consumer failed for delivery=${deliveryId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Generates a QR code for secure delivery handoff verification (merged
   * capability from the legacy deliveryService module).
   */
  generateHandoffQrCode!: (
    deliveryId: string,
    options?: GenerateHandoffQrOptions,
  ) => Promise<HandoffQrCodeResult>;
  async create(input: CreateDeliveryInput): Promise<IDelivery> {
    const existing = await Delivery.findOne({
      trackingNumber: input.trackingNumber,
    }).setOptions({ includeDeleted: true });

    if (existing) {
      throw new AppError('Delivery with this tracking number already exists', httpStatus.CONFLICT);
    }

    const { fundBy, ...rest } = input;
    const escrowConfigured =
      typeof input.escrowAmount === 'number' &&
      Number.isFinite(input.escrowAmount) &&
      input.escrowAmount > 0;

    const delivery = await deliveryRepository.create({
      ...rest,
      deliveryFeeAsset: validateAsset(input.deliveryFeeAsset ?? { code: 'XLM' }),
      escrowAsset: validateAsset(input.escrowAsset ?? { code: 'XLM' }),
      // Escrow-backed deliveries get a funding deadline so they cannot sit in
      // FUNDED-pending limbo forever (issue #247).
      ...(escrowConfigured
        ? {
            fundBy: fundBy ?? new Date(Date.now() + env.ESCROW_FUNDING_WINDOW_SECONDS * 1000),
          }
        : {}),
    });
    logger.info(`Delivery created: ${delivery.trackingNumber}`);

    // Fire-after-commit: the delivery is already persisted at this point.
    await this.emitMilestone(
      delivery,
      { name: MILESTONE_BY_STATUS[delivery.status], fromStatus: null },
      { type: 'system' },
    );
    return delivery;
  }

  async getById(id: string): Promise<IDelivery> {
    if (!Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    const delivery = await Delivery.findOne({ _id: id, isDeleted: { $ne: true } });
    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }
    return delivery;
  }

  /**
   * Delivery detail for API callers: the delivery document plus its
   * `completionVerification` status (issue #381), so callers can see
   * whether completion is blocked and why before attempting it.
   */
  async getDetail(id: string): Promise<DeliveryDetail> {
    const delivery = await this.getById(id);
    const completionVerification = await completionProofService.resolveVerification(delivery);
    return { ...delivery.toObject(), completionVerification };
  }

  async list(filters: DeliveryFilter): Promise<PaginatedResult<IDelivery>> {
    const { filter, page = 1, limit = 10, sort = { createdAt: -1 } } = filters;

    const query: Record<string, unknown> = {
      // Soft-deleted deliveries are only exposed via GET /deliveries/archived.
      isDeleted: { $ne: true },
      ...filter,
    };

    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      Delivery.find(query).sort(sort).skip(skip).limit(limit).exec(),
      Delivery.countDocuments(query).exec(),
    ]);

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async update(id: string, input: UpdateDeliveryInput & { status?: unknown }): Promise<IDelivery> {
    if (!Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    // Status is not a plain field update (issue #381): writing it here
    // would bypass the state machine and the completion proof gate.
    if (input.status !== undefined) {
      throw new AppError(
        'Delivery status cannot be changed through update. Use the status ' +
          'transition endpoint (PUT /api/v1/deliveries/:id/status).',
        httpStatus.BAD_REQUEST,
      );
    }

    const delivery = await Delivery.findByIdAndUpdate(
      id,
      { $set: input },
      { new: true, runValidators: true },
    );

    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }

    logger.info(`Delivery updated: ${delivery.trackingNumber}`);
    return delivery;
  }

  async archive(id: string, userId?: string): Promise<IDelivery> {
    if (!Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(id).setOptions({ includeDeleted: true });
    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }

    if (delivery.isDeleted) {
      throw new AppError('Delivery is already archived', httpStatus.CONFLICT);
    }

    return delivery.softDelete(userId);
  }

  async restore(id: string): Promise<IDelivery> {
    if (!Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(id).setOptions({ includeDeleted: true });
    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }

    if (!delivery.isDeleted) {
      throw new AppError('Delivery is not archived', httpStatus.CONFLICT);
    }

    return delivery.restore();
  }

  async listArchived(
    page = 1,
    limit = 10,
    sort: Record<string, SortOrder> = { deletedAt: -1 },
  ): Promise<PaginatedResult<IDelivery>> {
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      Delivery.find({ isDeleted: true })
        .setOptions({ includeDeleted: true })
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .exec(),
      Delivery.countDocuments({ isDeleted: true }).setOptions({ includeDeleted: true }).exec(),
    ]);

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Advance a delivery to a new status and notify the parties involved.
   *
   * The transition is applied with a conditional update that asserts the
   * current status, so two concurrent requests cannot both advance the same
   * delivery — the loser matches no document and is rejected with a 409.
   *
   * Push notifications are dispatched after the write commits, and never
   * affect the outcome: a delivery that has moved to `completed` stays
   * completed even if the push provider is unreachable.
   *
   * @throws {AppError} 400 — invalid delivery id, or an illegal transition.
   * @throws {AppError} 404 — delivery not found.
   * @throws {AppError} 409 — the delivery changed status concurrently.
   */
  async updateStatus(
    id: string,
    nextStatus: DeliveryStatus,
    actor: StatusTransitionActor = { type: 'system' },
    options: UpdateStatusOptions = {},
  ): Promise<IDelivery> {
    if (!Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    const current = await deliveryRepository.findById(id);
    if (!current) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }

    if (current.status === nextStatus) {
      throw new AppError(`Delivery is already in status '${nextStatus}'.`, httpStatus.CONFLICT);
    }

    const permitted = ALLOWED_TRANSITIONS[current.status] ?? [];
    if (!permitted.includes(nextStatus)) {
      throw new AppError(
        `Cannot transition a delivery from '${current.status}' to '${nextStatus}'.` +
          (permitted.length > 0
            ? ` Allowed next states: ${permitted.join(', ')}.`
            : ' This is a terminal state.'),
        httpStatus.BAD_REQUEST,
      );
    }

    // Fields stamped atomically with the transition (completion proof /
    // override record, issue #381).
    let transitionStamp: Record<string, unknown> | undefined;

    if (nextStatus === DeliveryStatus.COMPLETED) {
      // Proof of delivery must be on record before a delivery can be marked
      // completed — this is what ultimately unblocks its escrow release.
      await proofOfDeliveryService.assertProofOfDeliveryExists(id);

      // Completion gate (issue #381): a photo alone is not enough — a
      // verified on-chain handoff proof must exist, unless an
      // admin/enterprise actor explicitly overrides with a reason.
      const verification = await completionProofService.resolveVerification(current);
      const overrideReason = options.overrideReason?.trim();

      if (verification.proof) {
        transitionStamp = { onChainHandoffProof: verification.proof };
      } else if (overrideReason) {
        if (!actor.role || !COMPLETION_OVERRIDE_ROLES.includes(actor.role) || !actor.id) {
          throw new AppError(
            'Only an admin or enterprise user may override the completion proof gate.',
            httpStatus.FORBIDDEN,
          );
        }
        if (overrideReason.length < 3) {
          throw new AppError(
            'A completion override requires a meaningful reason.',
            httpStatus.BAD_REQUEST,
          );
        }
        // Audit first, fail closed: no audit entry, no override completion.
        await auditService.recordCompletionOverride({
          deliveryId: id,
          actorId: actor.id,
          role: actor.role,
          reason: overrideReason,
        });
        transitionStamp = {
          completionOverride: {
            by: actor.id,
            role: actor.role,
            reason: overrideReason,
            at: new Date(),
          },
        };
        logger.warn(
          `[DeliveryService] Completion proof gate overridden — delivery=${id} ` +
            `by=${actor.id} role=${actor.role}`,
        );
      } else {
        throw new AppError(
          'Delivery cannot be completed: no verified on-chain handoff proof exists ' +
            'for this delivery. Completion requires a processed on-chain ' +
            'handoff/attestation event, or an explicit admin/enterprise override ' +
            'with a reason (overrideReason).',
          httpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    }

    const updated = await deliveryRepository.transitionStatus(
      id,
      current.status,
      nextStatus,
      undefined,
      transitionStamp,
    );

    if (!updated) {
      // The conditional update matched nothing, so the status changed between
      // the read above and the write — a concurrent transition won.
      throw new AppError(
        'Delivery status changed concurrently. Retry with the current state.',
        httpStatus.CONFLICT,
      );
    }

    logger.info(
      `[DeliveryService] Status transition — delivery=${id} ` +
        `${current.status} -> ${nextStatus}`,
    );

    // Fire-and-forget by design: notification/webhook failures are recorded
    // inside their own services and must not roll back a committed transition.
    await this.emitMilestone(
      updated,
      { name: MILESTONE_BY_STATUS[nextStatus], fromStatus: current.status },
      actor,
    );

    return updated;
  }

  /**
   * Assign a driver to a delivery, **only if the Soroban escrow contract for
   * that delivery is fully initialised (locked)**.
   *
   * Guard rules (checked in order):
   *   1. Delivery must exist and not be soft-deleted.
   *   2. Delivery must not already be in a terminal state (completed/cancelled).
   *   3. Delivery must not already have a driver assigned.
   *   4. An Escrow record must exist for the delivery.
   *   5. The escrow `lockStatus` must be `LOCKED`.
   *      - `PENDING`  → contract initialisation has not completed yet (409).
   *      - `RELEASED` / `REFUNDED` / `DISPUTED` → funds are no longer held (409).
   *      - Missing escrow record → contract was never initialised (422).
   *
   * On success the delivery `status` is advanced to `ASSIGNED` and the
   * `driverId` field is set.  Both writes happen in the same document save so
   * there is no partial-update window.
   *
   * @throws {AppError} 400 — invalid delivery id format.
   * @throws {AppError} 404 — delivery not found.
   * @throws {AppError} 409 — delivery already assigned, completed, or cancelled.
   * @throws {AppError} 422 — escrow record absent (contract never initialised).
   * @throws {AppError} 409 — escrow exists but is not in LOCKED state.
   */
  async assignDriver(input: AssignDriverInput): Promise<IDelivery> {
    const { deliveryId, driverId } = input;

    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }

    // ── 1. Load delivery ────────────────────────────────────────────────────
    const delivery = await Delivery.findById(deliveryId);
    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }

    // ── 2. Guard: terminal statuses ─────────────────────────────────────────
    if (
      delivery.status === DeliveryStatus.COMPLETED ||
      delivery.status === DeliveryStatus.CANCELLED
    ) {
      throw new AppError(
        `Cannot assign a driver to a delivery with status '${delivery.status}'.`,
        httpStatus.CONFLICT,
      );
    }

    // ── 3. Guard: already assigned ──────────────────────────────────────────
    if (delivery.status === DeliveryStatus.ASSIGNED) {
      throw new AppError(
        'A driver has already been assigned to this delivery.',
        httpStatus.CONFLICT,
      );
    }

    // ── 4. Load escrow record ───────────────────────────────────────────────
    const escrow = await Escrow.findOne({ delivery: delivery._id });

    if (!escrow) {
      logger.warn(
        `[DeliveryService] assignDriver blocked — no escrow record for delivery=${deliveryId}`,
      );
      throw new AppError(
        'Driver assignment is not allowed: the Soroban escrow contract for this delivery ' +
          'has not been initialised. Ensure the escrow is funded on-chain before assigning a driver.',
        httpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // ── 5. Guard: escrow must be LOCKED ─────────────────────────────────────
    if (escrow.status !== EscrowStatus.LOCKED) {
      const statusDescriptions: Record<EscrowStatus, string> = {
        [EscrowStatus.PENDING]:
          'the escrow contract initialisation is still pending — funds have not been locked yet',
        [EscrowStatus.LOCKED]: '', // handled above (success path)
        [EscrowStatus.RELEASED]: 'the escrowed funds have already been released',
        [EscrowStatus.REFUNDED]: 'the escrowed funds have been refunded',
        [EscrowStatus.DISPUTED]: 'the escrow is currently under dispute',
        [EscrowStatus.EXPIRED]: 'the escrow lock has expired and is awaiting admin resolution',
        [EscrowStatus.RESOLVED]: 'the expired escrow has already been resolved by an admin',
      };

      const reason =
        statusDescriptions[escrow.status] ??
        `the escrow is in an unexpected state '${escrow.status}'`;

      logger.warn(
        `[DeliveryService] assignDriver blocked — escrow status=${escrow.status} ` +
          `delivery=${deliveryId}`,
      );

      throw new AppError(
        `Driver assignment rejected: ${reason}. ` +
          'The escrow contract must be in the LOCKED state before a driver can be assigned.',
        httpStatus.CONFLICT,
      );
    }

    // ── All guards passed — perform the assignment ──────────────────────────
    const previousStatus = delivery.status;
    delivery.driverId = driverId;
    delivery.status = DeliveryStatus.ASSIGNED;
    const updated = await delivery.save();

    logger.info(
      `[DeliveryService] Driver assigned — delivery=${deliveryId} ` +
        `driver=${driverId} escrow=${String(escrow._id)}`,
    );

    await this.emitMilestone(
      updated,
      {
        name: MILESTONE_BY_STATUS[DeliveryStatus.ASSIGNED],
        fromStatus: previousStatus,
        payload: { driverId: String(driverId) },
      },
      { type: 'system' },
    );

    return updated;
  }
}

export const deliveryService = new DeliveryService();
// ─── Handoff QR code ─────────────────────────────────────────────────────────
//
// QR issuance/regeneration policy (TTL, renewal rules, atomic invalidation,
// audit) lives in `deliveryQrService.ts` (issue #380). It is attached onto
// the canonical `deliveryService` singleton via prototype delegation so
// `deliveryService.generateHandoffQrCode(id)` works without changing
// controller or DI call sites.

import { deliveryQrService } from './deliveryQrService';
import type { GenerateHandoffQrOptions, HandoffQrCodeResult } from './deliveryQrService';

export type { GenerateHandoffQrOptions, HandoffQrCodeResult };

DeliveryService.prototype.generateHandoffQrCode = async function (
  this: DeliveryService,
  deliveryId: string,
  options?: GenerateHandoffQrOptions,
): Promise<HandoffQrCodeResult> {
  return deliveryQrService.generateHandoffQrCode(deliveryId, options);
};
