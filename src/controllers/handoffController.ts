import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../models/Delivery';
import auditService from '../services/auditService';
import { hashQrToken, verifyQrToken } from '../utils/qrToken';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

/**
 * POST /api/v1/deliveries/:id/handoff/verify
 *
 * Enforces the QR expiry policy (issue #380): the signed token must be
 * unexpired, must be the delivery's current token (a regenerated token
 * invalidates every prior one), and must not have been used before. The
 * claim is a single atomic update, so concurrent scans — and a scan racing
 * a regeneration — produce exactly one winner.
 */
export async function verifyHandoffQr(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const deliveryId = req.params.id;
  const device = String(req.headers['user-agent'] ?? '').slice(0, 512);
  const ip = req.ip?.slice(0, 64);
  const user = (req as Request & { user?: { id?: string; _id?: unknown; userId?: string } }).user;
  const actorId = user?.id ?? user?.userId ?? (user?._id ? String(user._id) : undefined);
  const now = new Date();

  try {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    let decoded;
    try {
      decoded = verifyQrToken(token, now.getTime());
    } catch (error) {
      const expired = error instanceof Error && error.message.includes('expired');
      await auditService.recordHandoffScan({
        deliveryId,
        token: hashQrToken(token),
        outcome: expired ? 'expired' : 'invalid',
        device,
        ip,
        actorId,
      });
      await auditService.flushHandoffScans();
      throw new AppError(
        expired ? 'QR token has expired' : 'Invalid QR token',
        expired ? StatusCodes.CONFLICT : StatusCodes.BAD_REQUEST,
      );
    }

    if (decoded.deliveryId !== deliveryId) {
      await auditService.recordHandoffScan({
        deliveryId,
        token: hashQrToken(token),
        outcome: 'invalid',
        device,
        ip,
        actorId,
      });
      await auditService.flushHandoffScans();
      throw new AppError('QR token does not belong to this delivery', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findOneAndUpdate(
      {
        _id: deliveryId,
        status: DeliveryStatus.IN_PROGRESS,
        handoffTokenHash: hashQrToken(token),
        // Stored expiry mirrors the signed expiry; strictly-after-now
        // matches verifyQrToken's "expired at expiresAt" border.
        handoffTokenExpiresAt: { $gt: now },
        $or: [{ handoffTokenUsedAt: { $exists: false } }, { handoffTokenUsedAt: null }],
      },
      { $set: { handoffTokenUsedAt: now } },
      { new: true },
    ).lean();

    if (!delivery) {
      await auditService.recordHandoffScan({
        deliveryId,
        token: hashQrToken(token),
        outcome: 'reused',
        device,
        ip,
        actorId,
      });
      await auditService.flushHandoffScans();
      throw new AppError('QR token is expired, superseded, or already used', StatusCodes.CONFLICT);
    }

    await auditService.recordHandoffScan({
      deliveryId,
      token: hashQrToken(token),
      outcome: 'verified',
      device,
      ip,
      actorId,
    });
    await auditService.flushHandoffScans();
    sendSuccess(
      res,
      { verified: true, deliveryId, expiresAt: decoded.expiresAt },
      'Handoff verified',
      StatusCodes.OK,
    );
  } catch (error) {
    next(error);
  }
}
