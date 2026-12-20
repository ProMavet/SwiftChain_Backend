/**
 * proofOfDeliveryService.ts
 *
 * Enforces that a driver uploads photographic evidence before a delivery
 * can be marked completed or its escrow released.
 *
 * The image is written through the same storage driver abstraction used
 * for dispute evidence (`services/storage.service.ts`), which currently
 * backs onto local disk or S3; the driver interface is what a future IPFS
 * backend would implement, so this service does not hard-code S3.
 */

import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import Delivery, { IDelivery, DeliveryStatus, IProofOfDelivery } from '../models/Delivery';
import { getStorageDriver } from './storage.service';
import { dlqService } from './dlqService';
import env from '../config/env';
import AppError from '../utils/AppError';
import logger from '../config/logger';
import { withRetry, isTransientRpcError } from '../utils/rpcRetry';
import crypto from 'crypto';

// ─── Constraints ───────────────────────────────────────────────────────────────

/** MIME types accepted for proof-of-delivery uploads. */
export const ALLOWED_PROOF_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

// ─── DTOs ──────────────────────────────────────────────────────────────────────

export interface UploadProofOfDeliveryInput {
  deliveryId: string;
  uploadedBy: string;
  originalName: string;
  mimeType: string;
  buffer: Buffer;
  sizeBytes: number;
  latitude?: number;
  longitude?: number;
}

// ─── Content hash ──────────────────────────────────────────────────────────────

/**
 * SHA-256 content hash (lowercase hex) of a proof-of-delivery photo payload.
 *
 * This is the value persisted as `proofOfDelivery.contentHash`, carried as
 * `photoHash` in the signed payload, and asserted by the on-chain
 * attestation — all three must agree, so they all derive from this helper.
 */
export function computeProofContentHash(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Recompute the content hash of `buffer` and compare it, in constant time,
 * against a previously persisted/attested hash.
 *
 * Any tampering with the stored bytes — down to a single flipped bit —
 * changes the digest and fails this comparison. A malformed expected hash
 * (non-hex, wrong length) fails closed rather than throwing.
 */
export function verifyProofContentHash(buffer: Buffer, expectedHash: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHash)) return false;
  const actual = Buffer.from(computeProofContentHash(buffer), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ─── On-chain attestation ──────────────────────────────────────────────────────

/**
 * The attestation asserted on-chain for a delivery's proof of delivery.
 *
 * Built exclusively from the persisted proof record (never from caller
 * input), after checking that the persisted `contentHash`, the signed
 * payload's `photoHash`, and the payload signature all agree — so the value
 * submitted to the chain is exactly the hash of the uploaded photo.
 */
export interface ProofAttestation {
  /** DLQ payload discriminator; also identifies the submission kind. */
  type: 'proof_of_delivery_attestation';
  schema: 'swiftchain.pod.v1';
  deliveryId: string;
  driverId: string;
  /** SHA-256 hex of the photo payload — the hash asserted on-chain. */
  photoHash: string;
  /** Storage key the photo can be retrieved from. */
  photoRef: string;
  canonicalPayload: string;
  signature: string;
}

/** Outcome of a successful attestation submission. */
export interface ProofAttestationSubmission {
  transactionHash: string;
  ledger?: number;
}

/**
 * RPC seam for submitting a proof attestation to the chain.
 *
 * The concrete Soroban client (contract call construction, signing,
 * submission) is supplied by the caller, mirroring the `ISorobanRpcClient`
 * provider pattern; this service owns the integrity checks, the
 * transient-failure retry policy, and dead-lettering on terminal failure.
 * Unit tests substitute a fake implementation — no network, no credentials.
 */
export interface ProofAttestationRpcClient {
  submitAttestation(attestation: ProofAttestation): Promise<ProofAttestationSubmission>;
}

/** Retry tuning for {@link ProofOfDeliveryService.submitAttestation}. */
export interface SubmitProofAttestationOptions {
  /** Maximum submission attempts (including the first). Defaults to `SOROBAN_RPC_MAX_RETRIES`. */
  maxAttempts?: number;
  /** Base backoff delay in ms. Defaults to `SOROBAN_RPC_RETRY_BASE_MS`. */
  baseDelayMs?: number;
  /** Backoff cap in ms. Defaults to `SOROBAN_RPC_RETRY_MAX_MS`. */
  maxDelayMs?: number;
}

/** Result of a confirmed attestation submission. */
export interface SubmitProofAttestationResult extends ProofAttestationSubmission {
  attestation: ProofAttestation;
  /** Number of submission attempts made (1 = first attempt succeeded). */
  attempts: number;
}

// ─── Service ───────────────────────────────────────────────────────────────────

export class ProofOfDeliveryService {
  /**
   * Validate, persist, and attach a proof-of-delivery image to a delivery.
   *
   * Business rules enforced here:
   *  - `deliveryId` must reference an existing, non-terminal delivery.
   *  - Only the driver assigned to the delivery (or an admin) may upload.
   *  - MIME type must be an accepted image type.
   *  - File size must not exceed `PROOF_OF_DELIVERY_MAX_SIZE_MB`.
   *
   * @throws {AppError} 400 — invalid id or unsupported file.
   * @throws {AppError} 403 — the uploader is not the delivery's assigned driver.
   * @throws {AppError} 404 — delivery not found.
   * @throws {AppError} 409 — delivery is already completed or cancelled.
   * @throws {AppError} 413 — file exceeds the configured size limit.
   * @throws {AppError} 415 — unsupported MIME type.
   */
  async uploadProofOfDelivery(input: UploadProofOfDeliveryInput): Promise<IDelivery> {
    const { deliveryId, uploadedBy, originalName, mimeType, buffer, sizeBytes } = input;

    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(deliveryId);
    if (!delivery) {
      throw new AppError('Delivery not found.', StatusCodes.NOT_FOUND);
    }

    if (
      delivery.status === DeliveryStatus.COMPLETED ||
      delivery.status === DeliveryStatus.CANCELLED
    ) {
      throw new AppError(
        `Cannot upload proof of delivery for a delivery with status '${delivery.status}'.`,
        StatusCodes.CONFLICT,
      );
    }

    if (delivery.driverId && delivery.driverId !== uploadedBy) {
      throw new AppError(
        'Only the driver assigned to this delivery may upload proof of delivery.',
        StatusCodes.FORBIDDEN,
      );
    }

    if (!ALLOWED_PROOF_MIME_TYPES.includes(mimeType as (typeof ALLOWED_PROOF_MIME_TYPES)[number])) {
      throw new AppError(
        `Unsupported file type "${mimeType}". Allowed types: ${ALLOWED_PROOF_MIME_TYPES.join(
          ', ',
        )}.`,
        StatusCodes.UNSUPPORTED_MEDIA_TYPE,
      );
    }

    const maxBytes = env.PROOF_OF_DELIVERY_MAX_SIZE_MB * 1024 * 1024;
    if (sizeBytes > maxBytes) {
      throw new AppError(
        `File exceeds the maximum allowed size of ${env.PROOF_OF_DELIVERY_MAX_SIZE_MB}MB.`,
        StatusCodes.REQUEST_TOO_LONG,
      );
    }

    const driver = getStorageDriver();
    const stored = await driver.upload(
      buffer,
      `proof-of-delivery/${deliveryId}/${originalName}`,
      mimeType,
    );

    const contentHash = computeProofContentHash(buffer);
    const signedAt = new Date();
    const payload = {
      schema: 'swiftchain.pod.v1',
      deliveryId,
      driverId: uploadedBy,
      photoHash: contentHash,
      photoRef: stored.key,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      timestamp: signedAt.toISOString(),
    };
    const canonicalPayload = JSON.stringify(payload);
    const signature = crypto
      .createHmac('sha256', env.POD_ATTESTATION_SECRET)
      .update(canonicalPayload)
      .digest('hex');

    const proofOfDelivery: IProofOfDelivery = {
      storageKey: stored.key,
      imageUrl: stored.url,
      storageDriver: env.UPLOAD_STORAGE_DRIVER,
      mimeType,
      sizeBytes,
      uploadedBy,
      uploadedAt: signedAt,
      contentHash,
      signedPayload: {
        payload,
        canonicalPayload,
        signature,
        signedAt,
      },
    };

    delivery.proofOfDelivery = proofOfDelivery;
    await delivery.save();

    logger.info(
      `[ProofOfDeliveryService] Uploaded — delivery=${deliveryId} uploadedBy=${uploadedBy} ` +
        `key=${stored.key} sizeBytes=${sizeBytes}`,
    );

    return delivery;
  }

  /**
   * Fetch the proof-of-delivery record for a delivery, if any.
   *
   * @throws {AppError} 400 — malformed delivery id.
   * @throws {AppError} 404 — delivery not found.
   */
  async getProofOfDelivery(deliveryId: string): Promise<IProofOfDelivery | null> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(deliveryId).select('proofOfDelivery');
    if (!delivery) {
      throw new AppError('Delivery not found.', StatusCodes.NOT_FOUND);
    }

    return delivery.proofOfDelivery ?? null;
  }

  /**
   * Guard used before a delivery is marked completed or its escrow is
   * released: throws unless proof of delivery is on record.
   *
   * @throws {AppError} 422 — no proof of delivery on record.
   */
  async assertProofOfDeliveryExists(deliveryId: string): Promise<void> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(deliveryId).select('proofOfDelivery');
    if (!delivery?.proofOfDelivery) {
      throw new AppError(
        'Proof of delivery is required before this delivery can be completed or its escrow released.',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
  }

  /**
   * Verify the authenticity of a proof-of-delivery record's signed payload.
   *
   * This can be used to detect tampering by third parties.
   *
   * @param {IProofOfDelivery} proof - The proof-of-delivery record to verify.
   * @returns {boolean} `true` if the payload is valid and untampered, else `false`.
   */
  verifySignedPayload(proof: IProofOfDelivery): boolean {
    if (!proof.signedPayload?.canonicalPayload || !proof.signedPayload.signature) return false;
    const expected = crypto
      .createHmac('sha256', env.POD_ATTESTATION_SECRET)
      .update(proof.signedPayload.canonicalPayload)
      .digest('hex');
    const actual = Buffer.from(proof.signedPayload.signature, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    return (
      actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer)
    );
  }

  /**
   * Build the on-chain attestation for a delivery from its persisted proof.
   *
   * Integrity gate: the persisted `contentHash` must equal the signed
   * payload's `photoHash` and the payload signature must verify, otherwise
   * nothing is attested — asserting a hash that does not match the stored
   * proof would undermine the whole proof model.
   *
   * @throws {AppError} 400 — malformed delivery id.
   * @throws {AppError} 404 — delivery not found.
   * @throws {AppError} 422 — no proof on record, or the persisted hash /
   *   signed payload fail the integrity checks.
   */
  async buildAttestation(deliveryId: string): Promise<ProofAttestation> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(deliveryId).select('proofOfDelivery');
    if (!delivery) {
      throw new AppError('Delivery not found.', StatusCodes.NOT_FOUND);
    }

    const proof = delivery.proofOfDelivery;
    if (!proof?.signedPayload?.canonicalPayload || !proof.signedPayload.signature) {
      throw new AppError(
        'Proof of delivery with a signed payload is required before attestation.',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    const payload = proof.signedPayload.payload ?? {};
    const photoHash = typeof payload.photoHash === 'string' ? payload.photoHash : undefined;
    if (!photoHash || photoHash !== proof.contentHash) {
      throw new AppError(
        'Persisted proof content hash does not match the signed payload photo hash.',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    if (!this.verifySignedPayload(proof)) {
      throw new AppError(
        'Proof of delivery signed payload failed signature verification.',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    return {
      type: 'proof_of_delivery_attestation',
      schema: 'swiftchain.pod.v1',
      deliveryId,
      driverId: typeof payload.driverId === 'string' ? payload.driverId : proof.uploadedBy,
      photoHash,
      photoRef: typeof payload.photoRef === 'string' ? payload.photoRef : proof.storageKey,
      canonicalPayload: proof.signedPayload.canonicalPayload,
      signature: proof.signedPayload.signature,
    };
  }

  /**
   * Submit a delivery's proof attestation through the given RPC client.
   *
   * Transient RPC failures (rate limiting, 5xx, socket errors, timeouts —
   * see {@link isTransientRpcError}) are retried with exponential backoff
   * under the shared Soroban RPC policy; deterministic failures are not.
   * A submission that still fails terminally is dead-lettered with the full
   * attestation payload so it can be inspected and resubmitted, mirroring
   * the escrow-lock submission path in `stellarService`.
   *
   * @throws {AppError} 400/404/422 — see {@link buildAttestation}.
   * @throws {AppError} 502 — the attestation could not be submitted; the
   *   attempt has been recorded in the DLQ.
   */
  async submitAttestation(
    deliveryId: string,
    rpc: ProofAttestationRpcClient,
    options: SubmitProofAttestationOptions = {},
  ): Promise<SubmitProofAttestationResult> {
    const attestation = await this.buildAttestation(deliveryId);

    let attempts = 0;
    try {
      const submission = await withRetry(
        async () => {
          attempts += 1;
          const result = await rpc.submitAttestation(attestation);
          if (!result?.transactionHash) {
            throw new Error('Attestation RPC returned no transaction hash.');
          }
          return result;
        },
        {
          maxAttempts: options.maxAttempts ?? env.SOROBAN_RPC_MAX_RETRIES,
          baseDelayMs: options.baseDelayMs ?? env.SOROBAN_RPC_RETRY_BASE_MS,
          maxDelayMs: options.maxDelayMs ?? env.SOROBAN_RPC_RETRY_MAX_MS,
          jitter: env.SOROBAN_RPC_RETRY_JITTER_RATIO,
          operationName: 'submitProofAttestation',
          isRetryable: isTransientRpcError,
        },
      );

      logger.info(
        `[ProofOfDeliveryService] Attestation submitted — delivery=${deliveryId} ` +
          `photoHash=${attestation.photoHash} tx=${submission.transactionHash} ` +
          `attempts=${attempts}`,
      );

      return { ...submission, attestation, attempts };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        `[ProofOfDeliveryService] Attestation submission failed — delivery=${deliveryId} ` +
          `photoHash=${attestation.photoHash} attempts=${attempts}: ${message}`,
      );

      await dlqService.addEntry(attestation, message).catch((dlqError: unknown) => {
        const dlqMessage = dlqError instanceof Error ? dlqError.message : String(dlqError);
        logger.error(`[ProofOfDeliveryService] Failed to save attestation to DLQ: ${dlqMessage}`);
      });

      throw new AppError(
        `Proof-of-delivery attestation submission failed: ${message}`,
        StatusCodes.BAD_GATEWAY,
      );
    }
  }
}

export const proofOfDeliveryService = new ProofOfDeliveryService();
export default proofOfDeliveryService;
