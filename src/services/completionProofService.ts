/**
 * completionProofService.ts (issue #381)
 *
 * Resolves whether a delivery may enter `COMPLETED`: completion is gated on
 * a *verified on-chain handoff proof*, not merely on a proof-of-delivery
 * photo existing off-chain.
 *
 * There is no dedicated attestation collection in this codebase, so the
 * authoritative source is the indexer's own record of chain events:
 *
 *   1. An `EventCorrelation` row mapping an on-chain event to this delivery
 *      (entityType `delivery`), whose topic/metadata attests the handoff
 *      (see {@link HANDOFF_PROOF_TOPICS}), AND
 *   2. The linked `EventLog` entry in `processed` state — i.e. the indexer
 *      actually ingested and handled the event. A `pending`/`failed` log
 *      entry, or a correlation with no processed log behind it, is not proof.
 *
 * As a fallback for events recorded before correlations existed, a processed
 * `EventLog` entry on the delivery's contract whose plain `eventData`
 * attests the handoff for this delivery also counts.
 *
 * The only other way through the gate is an explicit admin/enterprise
 * override with a reason, stamped on the delivery and audit-logged by
 * `DeliveryService.updateStatus` (see `auditService.recordCompletionOverride`).
 */

import EventCorrelation from '../models/EventCorrelation';
import EventLog from '../models/EventLog';
import type { ICompletionOverride, IDelivery, IOnChainHandoffProof } from '../models/Delivery';

/**
 * Contract event topics that attest a completed handoff. A generic
 * `delivery_status_updated` event only counts when its metadata reports the
 * `completed` status (see {@link metadataAttestsHandoff}).
 */
export const HANDOFF_PROOF_TOPICS: readonly string[] = [
  'delivery_handoff_verified',
  'handoff_verified',
  'delivery_handoff_attested',
  'handoff_attested',
  'proof_of_delivery_attested',
  'delivery_completed',
];

export type OnChainHandoffProof = IOnChainHandoffProof;
export type CompletionOverride = ICompletionOverride;

export type CompletionVerificationStatus = 'verified' | 'override' | 'unverified';

/**
 * Verification status exposed on delivery detail so callers can see whether
 * (and why) completion is blocked.
 */
export interface CompletionVerification {
  status: CompletionVerificationStatus;
  /** A verified on-chain handoff proof exists. */
  verified: boolean;
  /** Proof-of-delivery photo is on record (still required alongside proof). */
  proofOfDeliveryPresent: boolean;
  /** The COMPLETED gate would pass right now (proof or override, plus photo). */
  canComplete: boolean;
  /** Why completion is blocked, or `null` when it is not. */
  blockedReason: string | null;
  proof: OnChainHandoffProof | null;
  override: CompletionOverride | null;
}

type DeliveryRef = Pick<
  IDelivery,
  '_id' | 'deliveryId' | 'trackingNumber' | 'contractId' | 'proofOfDelivery'
> & {
  completionOverride?: CompletionOverride;
  onChainHandoffProof?: OnChainHandoffProof;
};

/** True when event metadata itself attests a verified/completed handoff. */
function metadataAttestsHandoff(
  topic: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  if (topic && HANDOFF_PROOF_TOPICS.includes(topic)) return true;
  if (!metadata) return false;
  if (metadata.handoffVerified === true || metadata.proofVerified === true) return true;
  const status = metadata.status ?? metadata.newStatus ?? metadata.toStatus;
  return topic === 'delivery_status_updated' && status === 'completed';
}

export class CompletionProofService {
  /**
   * Resolve the completion-verification status for a delivery from the
   * database (indexer correlations + processed event log, plus any stamped
   * proof/override from a previous completion).
   */
  async resolveVerification(delivery: DeliveryRef): Promise<CompletionVerification> {
    const proofOfDeliveryPresent = Boolean(delivery.proofOfDelivery);
    const override = delivery.completionOverride ?? null;

    const proof = delivery.onChainHandoffProof ?? (await this.findOnChainProof(delivery));

    const status: CompletionVerificationStatus = proof
      ? 'verified'
      : override
        ? 'override'
        : 'unverified';

    let blockedReason: string | null = null;
    if (!proof && !override) {
      blockedReason =
        'No verified on-chain handoff proof exists for this delivery. Completion ' +
        'requires a processed on-chain handoff/attestation event, or an explicit ' +
        'admin/enterprise override with a reason.';
    } else if (!proofOfDeliveryPresent) {
      blockedReason = 'Proof of delivery is required before this delivery can be completed.';
    }

    return {
      status,
      verified: Boolean(proof),
      proofOfDeliveryPresent,
      canComplete: blockedReason === null,
      blockedReason,
      proof: proof ?? null,
      override,
    };
  }

  /** Find a verified on-chain handoff proof for the delivery, if one exists. */
  async findOnChainProof(delivery: DeliveryRef): Promise<OnChainHandoffProof | null> {
    // The indexer keys correlations by whichever identifier the contract
    // event carried: the Mongo id, the on-chain deliveryId, or (for
    // delivery_status_updated) the tracking number.
    const entityIds = [String(delivery._id), delivery.deliveryId, delivery.trackingNumber].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );

    const correlations = await EventCorrelation.find({
      entityType: 'delivery',
      entityId: { $in: entityIds },
    })
      .sort({ ledgerSequence: -1 })
      .limit(50)
      .lean();

    for (const correlation of correlations) {
      if (!metadataAttestsHandoff(correlation.topic, correlation.metadata)) continue;

      // The correlation alone is not proof: the underlying event must have
      // been fully processed by the indexer.
      const log = correlation.eventLogId
        ? await EventLog.findOne({ _id: correlation.eventLogId, status: 'processed' }).lean()
        : await EventLog.findOne({
            transactionHash: correlation.transactionHash,
            eventType: correlation.eventType,
            status: 'processed',
          }).lean();
      if (!log) continue;

      return {
        transactionHash: correlation.transactionHash,
        ledgerSequence: correlation.ledgerSequence,
        contractId: correlation.contractId,
        topic: correlation.topic ?? undefined,
        eventLogId: String(log._id),
        verifiedAt: log.processedAt ?? undefined,
      };
    }

    return this.findProofInEventLog(delivery, entityIds);
  }

  /**
   * Fallback for events recorded before correlations existed: a processed
   * delivery event on this delivery's contract whose plain `eventData`
   * attests the handoff for this delivery.
   */
  private async findProofInEventLog(
    delivery: DeliveryRef,
    entityIds: string[],
  ): Promise<OnChainHandoffProof | null> {
    if (!delivery.contractId) return null;

    const logs = await EventLog.find({
      eventType: 'delivery',
      contractId: delivery.contractId,
      status: 'processed',
    })
      .sort({ ledgerSequence: -1 })
      .limit(50)
      .lean();

    for (const log of logs) {
      const data = (log.eventData ?? {}) as Record<string, unknown>;
      const topic = typeof data.topic === 'string' ? data.topic : undefined;
      const eventDeliveryId = data.deliveryId ?? data.delivery_id ?? data.entityId;
      if (typeof eventDeliveryId !== 'string' || !entityIds.includes(eventDeliveryId)) continue;
      if (!metadataAttestsHandoff(topic, data)) continue;

      return {
        transactionHash: log.transactionHash,
        ledgerSequence: log.ledgerSequence,
        contractId: log.contractId ?? undefined,
        topic,
        eventLogId: String(log._id),
        verifiedAt: log.processedAt ?? undefined,
      };
    }

    return null;
  }
}

export const completionProofService = new CompletionProofService();
export default completionProofService;
