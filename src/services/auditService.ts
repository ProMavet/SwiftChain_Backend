import { Types } from 'mongoose';
import AuditLog from '../models/AuditLog';

export type HandoffAuditOutcome = 'verified' | 'invalid' | 'expired' | 'reused';

export interface HandoffScanInput {
  deliveryId?: string;
  token: string;
  outcome: HandoffAuditOutcome;
  device?: string;
  ip?: string;
  actorId?: string;
}

export interface HandoffQrRegenerationInput {
  deliveryId: string;
  actorId?: string;
  /** Why the token was (re)issued; see QrRegenerationReason in deliveryQrService. */
  reason: string;
  /** True when a prior token existed and was invalidated by this issuance. */
  regenerated: boolean;
  previousTokenHash: string | null;
  newTokenHash: string;
  previousExpiresAt: Date | null;
  expiresAt: Date;
  ttlSeconds: number;
}

export interface CompletionOverrideAuditInput {
  deliveryId: string;
  actorId: string;
  role: string;
  reason: string;
}

export class AuditService {
  private queue: Array<Record<string, unknown>> = [];

  /**
   * Persist one handoff QR issuance/regeneration audit record (issue #380).
   * Written immediately rather than queued: a regeneration must not report
   * success without its audit trail. Only token hashes are stored, never
   * the token itself.
   */
  async recordHandoffQrRegeneration(input: HandoffQrRegenerationInput): Promise<void> {
    await AuditLog.create({
      action: input.regenerated ? 'handoff.qr_regenerated' : 'handoff.qr_issued',
      actor:
        input.actorId && Types.ObjectId.isValid(input.actorId)
          ? new Types.ObjectId(input.actorId)
          : null,
      targetType: 'Delivery',
      targetId: Types.ObjectId.isValid(input.deliveryId)
        ? new Types.ObjectId(input.deliveryId)
        : null,
      description: input.regenerated
        ? `Handoff QR regenerated (${input.reason}); prior token invalidated`
        : `Handoff QR issued (${input.reason})`,
      meta: {
        reason: input.reason,
        regenerated: input.regenerated,
        previousTokenHash: input.previousTokenHash,
        newTokenHash: input.newTokenHash,
        previousExpiresAt: input.previousExpiresAt?.toISOString() ?? null,
        expiresAt: input.expiresAt.toISOString(),
        ttlSeconds: input.ttlSeconds,
        timestamp: new Date().toISOString(),
      },
    });
  }

  /**
   * Audit-log an admin/enterprise completion override (issue #381).
   *
   * Written synchronously (not queued like handoff scans) and allowed to
   * throw: the override path fails closed if the audit entry cannot be
   * recorded, so a delivery is never completed by override off the record.
   */
  async recordCompletionOverride(input: CompletionOverrideAuditInput): Promise<void> {
    await AuditLog.create({
      action: 'delivery.completion_override',
      actor: Types.ObjectId.isValid(input.actorId) ? new Types.ObjectId(input.actorId) : null,
      targetType: 'Delivery',
      targetId: Types.ObjectId.isValid(input.deliveryId)
        ? new Types.ObjectId(input.deliveryId)
        : null,
      description: `Delivery completed by ${input.role} override without verified on-chain handoff proof: ${input.reason}`,
      meta: {
        actorId: input.actorId,
        role: input.role,
        reason: input.reason,
        timestamp: new Date().toISOString(),
      },
    });
  }

  async recordHandoffScan(input: HandoffScanInput): Promise<void> {
    const targetId =
      input.deliveryId && Types.ObjectId.isValid(input.deliveryId)
        ? new Types.ObjectId(input.deliveryId)
        : null;

    this.queue.push({
      action: 'handoff.scan',
      actor:
        input.actorId && Types.ObjectId.isValid(input.actorId)
          ? new Types.ObjectId(input.actorId)
          : null,
      targetType: 'Delivery',
      targetId,
      description: `Handoff scan ${input.outcome}`,
      meta: {
        tokenOutcome: input.outcome,
        tokenHash: input.token,
        device: input.device?.slice(0, 512) ?? null,
        ip: input.ip?.slice(0, 64) ?? null,
        timestamp: new Date().toISOString(),
      },
    });

    if (this.queue.length >= 50) await this.flushHandoffScans();
  }

  async flushHandoffScans(): Promise<void> {
    if (!this.queue.length) return;
    const batch = this.queue.splice(0, 50);
    await AuditLog.insertMany(batch, { ordered: false });
  }

  async listHandoffScans(filters: {
    page: number;
    limit: number;
    outcome?: HandoffAuditOutcome;
    deliveryId?: string;
  }): Promise<{ items: unknown[]; total: number; page: number; limit: number }> {
    const page = Math.max(1, filters.page);
    const limit = Math.min(100, Math.max(1, filters.limit));
    const query: Record<string, unknown> = { action: 'handoff.scan' };
    if (filters.outcome) query['meta.tokenOutcome'] = filters.outcome;
    if (filters.deliveryId && Types.ObjectId.isValid(filters.deliveryId)) {
      query.targetId = new Types.ObjectId(filters.deliveryId);
    }

    const [items, total] = await Promise.all([
      AuditLog.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(query),
    ]);

    return { items, total, page, limit };
  }

  async countRepeatedFailures(deliveryId: string, ip?: string): Promise<number> {
    const query: Record<string, unknown> = {
      action: 'handoff.scan',
      'meta.tokenOutcome': { $ne: 'verified' },
    };
    if (Types.ObjectId.isValid(deliveryId)) {
      query.targetId = new Types.ObjectId(deliveryId);
    }
    if (ip) query['meta.ip'] = ip;
    return AuditLog.countDocuments(query);
  }
}

export const auditService = new AuditService();
export default auditService;
