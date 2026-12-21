import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import Delivery, { DeliveryStatus, IDelivery } from '../models/Delivery';
import { WebhookEvent } from '../models/WebhookSubscription';
import AppError from '../utils/AppError';
import { hashQrToken, verifyQrToken } from '../utils/qrToken';
import auditService, { HandoffAuditOutcome } from './auditService';
import { notificationService } from './notificationService';
import { webhookService } from './webhookService';
import { emitHandoffEvent } from '../sockets/connectionHandler';

export interface VerifyHandoffInput {
  deliveryId: string;
  token: string;
  device?: string;
  ip?: string;
  actorId?: string;
}

export interface VerifyHandoffResult {
  verified: true;
  deliveryId: string;
  expiresAt: string;
  proofReference: string;
  verificationReference: string;
}

export class HandoffService {
  async verifyHandoff(input: VerifyHandoffInput): Promise<VerifyHandoffResult> {
    const { deliveryId, token, device, ip, actorId } = input;
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID', StatusCodes.BAD_REQUEST);
    }

    let outcome: HandoffAuditOutcome = 'invalid';
    let decoded;
    try {
      decoded = verifyQrToken(token);
    } catch (error) {
      outcome = error instanceof Error && error.message.includes('expired') ? 'expired' : 'invalid';
      await this.recordFailure(deliveryId, token, outcome, device, ip, actorId);
      throw new AppError(
        outcome === 'expired' ? 'QR token has expired' : 'QR token is invalid',
        StatusCodes.BAD_REQUEST,
      );
    }

    if (decoded.deliveryId !== deliveryId) {
      await this.recordFailure(
        deliveryId,
        token,
        'invalid',
        device,
        ip,
        actorId,
        'QR token does not belong to this delivery',
      );
      throw new AppError('QR token does not belong to this delivery', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findOneAndUpdate(
      {
        _id: deliveryId,
        status: DeliveryStatus.IN_PROGRESS,
        handoffTokenHash: hashQrToken(token),
        handoffTokenExpiresAt: { $gt: new Date() },
        // #380: regeneration may clear usedAt to null as well as unset it.
        $or: [{ handoffTokenUsedAt: { $exists: false } }, { handoffTokenUsedAt: null }],
      },
      { $set: { handoffTokenUsedAt: new Date() } },
      { new: true, runValidators: true },
    ).lean();

    if (!delivery) {
      outcome = 'reused';
      await this.recordFailure(
        deliveryId,
        token,
        outcome,
        device,
        ip,
        actorId,
        'QR token is expired or already used',
      );
      throw new AppError('QR token is expired or already used', StatusCodes.CONFLICT);
    }

    await this.recordAudit(deliveryId, token, 'verified', device, ip, actorId);

    const proofReference =
      delivery.proofOfDelivery?.contentHash ??
      delivery.proofOfDelivery?.imageUrl ??
      delivery.handoffTokenHash ??
      deliveryId;
    const verificationReference =
      delivery.handoffTokenUsedAt?.toISOString() ?? new Date().toISOString();

    await this.notifySuccess(delivery, proofReference, verificationReference);

    return {
      verified: true,
      deliveryId,
      expiresAt: new Date(decoded.expiresAt).toISOString(),
      proofReference,
      verificationReference,
    };
  }

  private async recordFailure(
    deliveryId: string,
    token: string,
    outcome: HandoffAuditOutcome,
    device?: string,
    ip?: string,
    actorId?: string,
    reason?: string,
  ): Promise<void> {
    await this.recordAudit(deliveryId, token, outcome, device, ip, actorId);

    try {
      const delivery = await Delivery.findById(deliveryId);
      if (delivery) {
        await this.notifyFailure(
          delivery,
          reason ??
            (outcome === 'expired'
              ? 'QR token has expired'
              : outcome === 'reused'
                ? 'QR token is already used'
                : 'QR token is invalid'),
        );
      }
    } catch (error) {
      // Handoff notification failures must never replace the verification outcome.
    }
  }

  private async recordAudit(
    deliveryId: string,
    token: string,
    outcome: HandoffAuditOutcome,
    device?: string,
    ip?: string,
    actorId?: string,
  ): Promise<void> {
    try {
      await auditService.recordHandoffScan({
        deliveryId,
        token: hashQrToken(token),
        outcome,
        device,
        ip,
        actorId,
      });
      await auditService.flushHandoffScans();
    } catch {
      // Audit persistence is best-effort and must not change handoff outcome.
    }
  }

  private async notifySuccess(
    delivery: IDelivery,
    proofReference: string,
    verificationReference: string,
  ): Promise<void> {
    emitHandoffEvent(String(delivery._id), {
      deliveryId: String(delivery._id),
      event: 'handoff.verified',
      outcome: 'verified',
      proofReference,
      verificationReference,
      handoffTokenHash: delivery.handoffTokenHash,
      occurredAt: new Date().toISOString(),
    });

    await Promise.allSettled([
      notificationService.notifyHandoffVerified(delivery),
      webhookService.dispatchHandoffEvent(delivery, WebhookEvent.HANDOFF_VERIFIED, {
        proofReference,
        verificationReference,
      }),
    ]);
  }

  private async notifyFailure(delivery: IDelivery, reason: string): Promise<void> {
    const proofReference =
      delivery.proofOfDelivery?.contentHash ??
      delivery.proofOfDelivery?.imageUrl ??
      delivery.handoffTokenHash ??
      String(delivery._id);

    emitHandoffEvent(String(delivery._id), {
      deliveryId: String(delivery._id),
      event: 'handoff.failed',
      outcome: 'failed',
      reason,
      proofReference,
      handoffTokenHash: delivery.handoffTokenHash,
      occurredAt: new Date().toISOString(),
    });

    await Promise.allSettled([
      notificationService.notifyHandoffFailed(delivery, reason),
      webhookService.dispatchHandoffEvent(delivery, WebhookEvent.HANDOFF_FAILED, {
        reason,
        proofReference,
      }),
    ]);
  }
}

export const handoffService = new HandoffService();
export default handoffService;
