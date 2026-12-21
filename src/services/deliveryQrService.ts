import { Types } from 'mongoose';
import QRCode from 'qrcode';
import httpStatus from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../models/Delivery';
import auditService from './auditService';
import logger from '../config/logger';
import { AppError } from '../utils/AppError';
import { hashQrToken, issueQrToken } from '../utils/qrToken';

/**
 * Handoff QR expiry policy and safe regeneration (issue #380).
 *
 * Policy:
 * - Token lifetime is the validated `QR_TOKEN_TTL_SECONDS` config
 *   (1–86400s, default 1800s); the expiry stored on the delivery is the
 *   exact expiry embedded in the signed token, never recomputed.
 * - A token verifies strictly before its expiry instant.
 * - Regeneration is allowed only before verification: once a token has
 *   been used (`handoffTokenUsedAt` set) no new token may be issued.
 * - Regeneration atomically invalidates the prior token. The swap is a
 *   compare-and-swap on the previous token hash (and on the token still
 *   being unused), so two concurrent regenerations cannot both win: the
 *   loser gets a 409 and the winner's token is the only valid one. An
 *   in-process in-flight guard rejects a second regeneration for the same
 *   delivery while one is already running (the CAS covers the
 *   cross-process race), so a caller never receives a QR code that a
 *   concurrent regeneration has already silently invalidated. The same
 *   CAS guard makes regeneration vs. verification mutually exclusive —
 *   whichever atomic update lands first wins.
 * - Every issuance/regeneration is logged and written to the audit trail
 *   with its reason; only token hashes are recorded.
 */

export const QR_REGENERATION_REASONS = [
  'initial_issue',
  'expired_token',
  'renewal_requested',
  'lost_or_unreadable',
  'recipient_changed',
  'security_concern',
] as const;

export type QrRegenerationReason = (typeof QR_REGENERATION_REASONS)[number];

export interface GenerateHandoffQrOptions {
  /** Caller-supplied reason; must be one of QR_REGENERATION_REASONS. */
  reason?: string;
  /** Authenticated user requesting the (re)issuance, for the audit trail. */
  actorId?: string;
  /** Clock override for tests; defaults to the current time. */
  now?: Date;
}

export interface HandoffQrCodeResult {
  /** Base64 PNG data URL of the QR code. */
  qrCode: string;
  /** Signed verification token (kept out of API responses). */
  token: string;
  /** When the token expires. */
  expiresAt: Date;
  /** Delivery the QR code belongs to. */
  deliveryId: string;
  /** True when a prior token existed and was invalidated. */
  regenerated: boolean;
  /** Reason recorded for this (re)issuance. */
  reason: QrRegenerationReason;
  /** Configured token lifetime in seconds. */
  ttlSeconds: number;
}

const HANDOFF_TOKEN_FIELDS =
  '+handoffTokenHash +handoffTokenExpiresAt +handoffTokenUsedAt ' +
  '+handoffTokenRegeneratedAt +handoffTokenRegenerationCount';

function resolveReason(
  supplied: string | undefined,
  fallback: QrRegenerationReason,
): QrRegenerationReason {
  if (supplied === undefined || supplied === '') return fallback;
  if ((QR_REGENERATION_REASONS as readonly string[]).includes(supplied)) {
    return supplied as QrRegenerationReason;
  }
  throw new AppError(
    `Invalid QR regeneration reason. Allowed: ${QR_REGENERATION_REASONS.join(', ')}`,
    httpStatus.BAD_REQUEST,
  );
}

export class DeliveryQrService {
  /** Deliveries with a QR (re)issuance currently in flight in this process. */
  private readonly inFlight = new Set<string>();

  /**
   * Issue a handoff QR token, regenerating (and atomically invalidating
   * the prior token) when one already exists. Only allowed while the
   * delivery is IN_PROGRESS and no token has been verified yet.
   */
  async generateHandoffQrCode(
    deliveryId: string,
    options: GenerateHandoffQrOptions = {},
  ): Promise<HandoffQrCodeResult> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', httpStatus.BAD_REQUEST);
    }
    // Registered synchronously, before any await, so a concurrent call for
    // the same delivery always observes it and is rejected rather than
    // silently invalidating the QR code the first caller is about to get.
    if (this.inFlight.has(deliveryId)) {
      throw new AppError(
        'QR token regeneration already in progress for this delivery; retry shortly',
        httpStatus.CONFLICT,
      );
    }
    this.inFlight.add(deliveryId);
    try {
      return await this.issueHandoffQrCode(deliveryId, options);
    } finally {
      this.inFlight.delete(deliveryId);
    }
  }

  private async issueHandoffQrCode(
    deliveryId: string,
    options: GenerateHandoffQrOptions,
  ): Promise<HandoffQrCodeResult> {
    const now = options.now ?? new Date();

    const delivery = await Delivery.findById(deliveryId).select(HANDOFF_TOKEN_FIELDS).lean();
    if (!delivery) {
      throw new AppError('Delivery not found', httpStatus.NOT_FOUND);
    }
    if (String(delivery.status) !== DeliveryStatus.IN_PROGRESS) {
      throw new AppError(
        `Delivery is not eligible for handoff. Current status: ${delivery.status}`,
        httpStatus.BAD_REQUEST,
      );
    }
    if (delivery.handoffTokenUsedAt) {
      throw new AppError(
        'QR token has already been verified and cannot be regenerated',
        httpStatus.CONFLICT,
      );
    }

    const previousTokenHash = delivery.handoffTokenHash ?? null;
    const previousExpiresAt = delivery.handoffTokenExpiresAt
      ? new Date(delivery.handoffTokenExpiresAt)
      : null;
    const regenerated = previousTokenHash !== null;
    const reason = resolveReason(
      options.reason,
      !regenerated
        ? 'initial_issue'
        : previousExpiresAt && previousExpiresAt.getTime() <= now.getTime()
          ? 'expired_token'
          : 'renewal_requested',
    );

    const issued = issueQrToken(deliveryId, now.getTime());
    const newTokenHash = hashQrToken(issued.token);

    // Render before the swap so a rendering failure cannot strand the
    // delivery with an invalidated prior token and no replacement.
    const qrCode = await QRCode.toDataURL(
      JSON.stringify({ deliveryId, token: issued.token, type: 'swiftchain_handoff' }),
      {
        type: 'image/png',
        width: 300,
        margin: 2,
        color: { dark: '#000000', light: '#FFFFFF' },
      },
    );

    // Compare-and-swap: only succeeds if the token state we read is still
    // current — same prior hash (or still none) and still unverified.
    const updated = await Delivery.findOneAndUpdate(
      {
        _id: deliveryId,
        status: DeliveryStatus.IN_PROGRESS,
        $and: [
          { $or: [{ handoffTokenUsedAt: { $exists: false } }, { handoffTokenUsedAt: null }] },
          regenerated
            ? { handoffTokenHash: previousTokenHash }
            : { $or: [{ handoffTokenHash: { $exists: false } }, { handoffTokenHash: null }] },
        ],
      },
      {
        $set: {
          handoffTokenHash: newTokenHash,
          handoffTokenExpiresAt: issued.expiresAt,
          handoffTokenRegeneratedAt: now,
          handoffTokenLastRegenerationReason: reason,
        },
        $unset: { handoffTokenUsedAt: '' },
        $inc: { handoffTokenRegenerationCount: regenerated ? 1 : 0 },
      },
      { new: true, runValidators: true },
    ).lean();

    if (!updated) {
      throw await this.conflictError(deliveryId);
    }

    try {
      await auditService.recordHandoffQrRegeneration({
        deliveryId,
        actorId: options.actorId,
        reason,
        regenerated,
        previousTokenHash,
        newTokenHash,
        previousExpiresAt,
        expiresAt: issued.expiresAt,
        ttlSeconds: issued.ttlSeconds,
      });
    } catch (error) {
      // Fail closed: no successful response without an audit record. The
      // caller can simply regenerate again, invalidating this token.
      logger.error(
        `[DeliveryQrService] Audit write failed for QR regeneration delivery=${deliveryId} ` +
          `reason=${reason}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new AppError(
        'QR code was regenerated but could not be audit-logged; please regenerate again',
        httpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    logger.info(
      `[DeliveryQrService] Handoff QR ${regenerated ? 'regenerated' : 'issued'} ` +
        `delivery=${deliveryId} reason=${reason} ttlSeconds=${issued.ttlSeconds} ` +
        `expiresAt=${issued.expiresAt.toISOString()} actor=${options.actorId ?? 'unknown'}`,
    );

    return {
      qrCode,
      token: issued.token,
      expiresAt: issued.expiresAt,
      deliveryId,
      regenerated,
      reason,
      ttlSeconds: issued.ttlSeconds,
    };
  }

  /** Explain why the compare-and-swap lost, from the now-current state. */
  private async conflictError(deliveryId: string): Promise<AppError> {
    const current = await Delivery.findById(deliveryId).select(HANDOFF_TOKEN_FIELDS).lean();
    if (current?.handoffTokenUsedAt) {
      return new AppError(
        'QR token has already been verified and cannot be regenerated',
        httpStatus.CONFLICT,
      );
    }
    if (current && String(current.status) !== DeliveryStatus.IN_PROGRESS) {
      return new AppError(
        `Delivery is not eligible for handoff. Current status: ${current.status}`,
        httpStatus.CONFLICT,
      );
    }
    return new AppError(
      'QR token was regenerated concurrently; retry to get the current code',
      httpStatus.CONFLICT,
    );
  }
}

export const deliveryQrService = new DeliveryQrService();
export default deliveryQrService;
