import { Request, Response, NextFunction } from 'express';
import httpStatus from 'http-status-codes';
import {
  deliveryService,
  CreateDeliveryInput,
  UpdateDeliveryInput,
  AssignDriverInput,
} from '../services/delivery.service';
// ETA lookups live in the dedicated delivery service; aliased so the two
// service modules can be imported side by side.
import { deliveryService as deliveryEtaService } from '../services/deliveryService';
import { sendSuccess, sendError } from '../utils/responseWrapper';
import { resolveQueryOptions, buildPaginationMeta } from '../middlewares/queryMiddleware';

interface AuthenticatedRequest extends Request {
  user?: { id?: string; _id?: unknown; userId?: string };
}

export class DeliveryController {
  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const input: CreateDeliveryInput = {
        trackingNumber: req.body.trackingNumber,
        customer: req.body.customer,
        pickup: req.body.pickup,
        dropoff: req.body.dropoff,
        package: req.body.package,
        deliveryFee: req.body.deliveryFee,
        deliveryFeeAsset: req.body.deliveryFeeAsset,
        escrowAmount: req.body.escrowAmount,
        escrowAsset: req.body.escrowAsset,
        notes: req.body.notes,
      };

      const delivery = await deliveryService.create(input);
      sendSuccess(res, delivery, 'Delivery created successfully', httpStatus.CREATED);
    } catch (error) {
      next(error);
    }
  }

  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // Detail includes completionVerification (issue #381) so callers can
      // see whether/why completion is blocked.
      const delivery = await deliveryService.getDetail(req.params.id);
      sendSuccess(res, delivery, 'Delivery retrieved successfully', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/v1/deliveries/:id/eta
   *
   * Calculates the delivery ETA from the stored pickup/dropoff coordinates.
   *
   * Responses:
   *   200 — ETA calculated successfully.
   *   400 — delivery ID missing.
   *   404 — delivery not found.
   *   500 — routing failure or delivery without complete coordinates.
   */
  async getDeliveryETA(req: Request, res: Response, _next: NextFunction): Promise<void> {
    const { id } = req.params;

    if (!id) {
      sendError(res, 'Delivery ID is required', httpStatus.BAD_REQUEST);
      return;
    }

    try {
      const result = await deliveryEtaService.calculateDeliveryETA({ deliveryId: id });
      sendSuccess(res, result, 'ETA calculated successfully', httpStatus.OK);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const statusCode = errorMessage.includes('not found')
        ? httpStatus.NOT_FOUND
        : httpStatus.INTERNAL_SERVER_ERROR;
      sendError(res, errorMessage || 'Failed to calculate ETA', statusCode);
    }
  }

  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { filter, page, limit, sort } = resolveQueryOptions(req);

      const result = await deliveryService.list({ filter, page, limit, sort });
      sendSuccess(
        res,
        {
          deliveries: result.data,
          meta: buildPaginationMeta(result.total, result.page, result.limit),
        },
        'Deliveries retrieved successfully',
        httpStatus.OK,
      );
    } catch (error) {
      next(error);
    }
  }

  async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // No `status`: status changes go through the state-machine endpoint
      // only (issue #381) — the service rejects a status field here.
      const input: UpdateDeliveryInput = {
        driver: req.body.driver,
        estimatedDistance: req.body.estimatedDistance,
        estimatedDuration: req.body.estimatedDuration,
        stellarTransactionId: req.body.stellarTransactionId,
        notes: req.body.notes,
      };

      const delivery = await deliveryService.update(req.params.id, input);
      sendSuccess(res, delivery, 'Delivery updated successfully', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }

  async archive(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = (req as AuthenticatedRequest).user?.id;
      const delivery = await deliveryService.archive(req.params.id, userId);
      sendSuccess(res, delivery, 'Delivery archived successfully', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }

  async restore(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const delivery = await deliveryService.restore(req.params.id);
      sendSuccess(res, delivery, 'Delivery restored successfully', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }

  async listArchived(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { page, limit, sort } = resolveQueryOptions(req);

      const result = await deliveryService.listArchived(page, limit, sort);
      sendSuccess(
        res,
        {
          deliveries: result.data,
          meta: buildPaginationMeta(result.total, result.page, result.limit),
        },
        'Archived deliveries retrieved successfully',
        httpStatus.OK,
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /api/v1/deliveries/:id/assign-driver
   *
   * Assigns a driver to a delivery.  The request is rejected with a clear
   * error if the delivery's Soroban escrow contract has not been successfully
   * initialised (i.e. the escrow record is absent or its `lockStatus` is not
   * `LOCKED`).
   *
   * Body: { driverId: string }
   *
   * Responses:
   *   200 — driver assigned, returns updated delivery document.
   *   400 — invalid delivery id or missing driverId.
   *   404 — delivery not found.
   *   409 — delivery already assigned / completed / cancelled, or escrow not LOCKED.
   *   422 — escrow record does not exist (contract never initialised).
   */
  async assignDriver(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const input: AssignDriverInput = {
        deliveryId: req.params.id,
        driverId: req.body.driverId,
      };

      const delivery = await deliveryService.assignDriver(input);
      sendSuccess(res, delivery, 'Driver assigned successfully.', httpStatus.OK);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET  /api/v1/deliveries/:id/qrcode            (?reason=...)
   * POST /api/v1/deliveries/:id/qrcode/regenerate ({ reason })
   *
   * Generates a QR code for secure delivery handoff verification.
   * QR encodes delivery ID and a time-limited HMAC-signed token
   * (QR_TOKEN_TTL_SECONDS). Regenerating before verification atomically
   * invalidates the prior token; after verification it is rejected (409).
   * Every (re)issuance is audit-logged with its reason (issue #380).
   *
   * @requires Authentication — only authorized parties can generate
   * @param id - Delivery MongoDB document ID
   * @returns JSON with base64 QR code image and expiry
   */
  async generateHandoffQrCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const reason =
        typeof req.body?.reason === 'string'
          ? req.body.reason
          : typeof req.query.reason === 'string'
            ? req.query.reason
            : undefined;
      const user = (req as AuthenticatedRequest).user;
      const actorId = user?.id ?? user?.userId ?? (user?._id ? String(user._id) : undefined);

      const result = await deliveryService.generateHandoffQrCode(id, { reason, actorId });

      sendSuccess(
        res,
        {
          deliveryId: result.deliveryId,
          qrCode: result.qrCode, // base64 PNG data URL
          expiresAt: result.expiresAt,
          ttlSeconds: result.ttlSeconds,
          regenerated: result.regenerated,
          reason: result.reason,
          // token NOT returned in response (security)
        },
        'QR code generated successfully',
        httpStatus.OK,
      );
    } catch (error) {
      next(error);
    }
  }
}

export const deliveryController = new DeliveryController();
