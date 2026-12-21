import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import { sendSuccess } from '../utils/responseWrapper';
import handoffService from '../services/handoffService';

/**
 * POST /api/v1/deliveries/:id/handoff/verify
 *
 * Enforces the QR expiry policy (issue #380): the signed token must be
 * unexpired, must be the delivery's current token (a regenerated token
 * invalidates every prior one), and must not have been used before. The
 * claim is a single atomic update in handoffService (main's extraction,
 * which also audits and notifies), so concurrent scans — and a scan racing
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

  try {
    const result = await handoffService.verifyHandoff({
      deliveryId,
      token,
      device,
      ip,
      actorId,
    });
    sendSuccess(res, result, 'Handoff verified', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
}
