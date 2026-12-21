/**
 * proofOfDeliveryService.ts
 *
 * Enforces that a driver uploads photographic evidence before a delivery
 * can be marked completed or its escrow released, and binds that evidence
 * into a signed payload so the handoff is tamper-evident as a whole: the
 * canonical payload ties together the delivery reference, the driver, the
 * photo hash/reference, the capture location and the timestamp, and is
 * signed with the attestation key at upload time.
 *
 * Signing key: when `POD_ATTESTATION_SIGNING_KEY` (a Stellar secret seed,
 * `S...`) is configured the payload is signed with Ed25519 and the public
 * key is persisted alongside it, so any third party can verify it with
 * {@link verifySignedPodPayload} without holding a secret. Without it the
 * service falls back to the legacy HMAC-SHA256 attestation secret
 * (`POD_ATTESTATION_SECRET`), which only secret holders can verify.
 *
 * The image is written through the same storage driver abstraction used
 * for dispute evidence (`services/storage.service.ts`), which currently
 * backs onto local disk or S3; the driver interface is what a future IPFS
 * backend would implement, so this service does not hard-code S3.
 */

import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import { Keypair } from '@stellar/stellar-sdk';
import Delivery, {
  IDelivery,
  DeliveryStatus,
  IProofOfDelivery,
  IProofOfDeliveryPayload,
  ISignedProofOfDeliveryPayload,
} from '../models/Delivery';
import { getStorageDriver } from './storage.service';
import { dlqService } from './dlqService';
import env from '../config/env';
import AppError from '../utils/AppError';
import logger from '../config/logger';
import { withRetry, isTransientRpcError } from '../utils/rpcRetry';
import ProofShare from '../models/ProofShare';
import { UserRole } from '../interfaces/IUser';

// ─── Constraints ───────────────────────────────────────────────────────────────

/** MIME types accepted for proof-of-delivery uploads. */
export const ALLOWED_PROOF_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** Schema identifier embedded in every signed PoD payload. */
export const POD_PAYLOAD_SCHEMA = 'swiftchain.pod.v1' as const;

export type PodSignatureAlgorithm = 'ed25519' | 'hmac-sha256';
export type ProofOfDeliveryPayload = IProofOfDeliveryPayload;
export type SignedProofOfDeliveryPayload = ISignedProofOfDeliveryPayload;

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

export interface ProofOfDeliveryServiceOptions {
  /** Stellar secret seed (`S...`) for Ed25519 attestation. Defaults to env. */
  signingKey?: string;
  /** HMAC attestation secret, used when no signing key is set. Defaults to env. */
  hmacSecret?: string;
}

export interface ProofOfDeliveryVerification {
  deliveryId: string;
  hasProofOfDelivery: boolean;
  /** True only when a signed payload is present and verifies untampered. */
  verified: boolean;
  algorithm?: PodSignatureAlgorithm;
  /** Attestation public key (`G...`) third parties can pin; Ed25519 only. */
  publicKey?: string;
  signedPayload: SignedProofOfDeliveryPayload | null;
}

// ─── Canonical payload ─────────────────────────────────────────────────────────

const PAYLOAD_KEYS = [
  'schema',
  'deliveryId',
  'driverId',
  'photoHash',
  'photoRef',
  'latitude',
  'longitude',
  'timestamp',
] as const;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isCoordinate = (value: unknown, bound: number): value is number | null =>
  value === null ||
  (typeof value === 'number' && Number.isFinite(value) && value >= -bound && value <= bound);

/**
 * Strict shape check for a `swiftchain.pod.v1` payload: exact field set,
 * hex photo hash, in-range coordinates (both set or both `null`) and a
 * canonical ISO-8601 timestamp. Anything else is not a payload this
 * schema version could have produced.
 */
export const isProofOfDeliveryPayload = (value: unknown): value is ProofOfDeliveryPayload => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  const keys = Object.keys(payload);
  if (keys.length !== PAYLOAD_KEYS.length || !PAYLOAD_KEYS.every((key) => key in payload)) {
    return false;
  }
  if (payload.schema !== POD_PAYLOAD_SCHEMA) return false;
  if (!isNonEmptyString(payload.deliveryId) || !isNonEmptyString(payload.driverId)) return false;
  if (!isNonEmptyString(payload.photoRef)) return false;
  if (typeof payload.photoHash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.photoHash)) {
    return false;
  }
  if (!isCoordinate(payload.latitude, 90) || !isCoordinate(payload.longitude, 180)) return false;
  if ((payload.latitude === null) !== (payload.longitude === null)) return false;
  if (typeof payload.timestamp !== 'string') return false;
  const parsed = new Date(payload.timestamp);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === payload.timestamp;
};

/**
 * Deterministic serialisation of a PoD payload — the exact bytes that are
 * signed. Field order is fixed by the schema, so the same payload always
 * canonicalises to the same string regardless of object key order.
 */
export const canonicalizePodPayload = (payload: ProofOfDeliveryPayload): string =>
  JSON.stringify({
    schema: payload.schema,
    deliveryId: payload.deliveryId,
    driverId: payload.driverId,
    photoHash: payload.photoHash,
    photoRef: payload.photoRef,
    latitude: payload.latitude,
    longitude: payload.longitude,
    timestamp: payload.timestamp,
  });

export interface BuildPodPayloadInput {
  deliveryId: string;
  driverId: string;
  photoHash: string;
  photoRef: string;
  latitude?: number;
  longitude?: number;
  timestamp: Date;
}

/**
 * Build a canonical PoD payload, validating the capture location.
 *
 * @throws {AppError} 400 — coordinates missing as a pair or out of range.
 */
export const buildPodPayload = (input: BuildPodPayloadInput): ProofOfDeliveryPayload => {
  const { latitude, longitude } = input;
  if ((latitude === undefined) !== (longitude === undefined)) {
    throw new AppError(
      'Proof of delivery location requires both latitude and longitude.',
      StatusCodes.BAD_REQUEST,
    );
  }
  if (
    latitude !== undefined &&
    longitude !== undefined &&
    (!Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180)
  ) {
    throw new AppError(
      'Proof of delivery location is out of range: latitude must be within ' +
        '[-90, 90] and longitude within [-180, 180].',
      StatusCodes.BAD_REQUEST,
    );
  }
  return {
    schema: POD_PAYLOAD_SCHEMA,
    deliveryId: input.deliveryId,
    driverId: input.driverId,
    photoHash: input.photoHash,
    photoRef: input.photoRef,
    latitude: latitude ?? null,
    longitude: longitude ?? null,
    timestamp: input.timestamp.toISOString(),
  };
};

// ─── Verification helper (third parties) ───────────────────────────────────────

export interface VerifySignedPodPayloadOptions {
  /**
   * Attestation public key (`G...`) the verifier trusts. Pin this for
   * Ed25519 payloads: without it, a payload re-signed with an attacker's
   * own key (and their public key embedded) would also verify.
   */
  expectedPublicKey?: string;
  /** HMAC secret; required to verify `hmac-sha256` payloads off-server. */
  hmacSecret?: string;
}

/**
 * Verify a signed PoD payload exactly as persisted/exposed by the API.
 *
 * Checks the payload schema, that the persisted canonical string is the
 * canonicalisation of the payload object (so editing either one alone is
 * detected), and the signature over those bytes. Ed25519 payloads verify
 * from the embedded public key alone; HMAC payloads need the shared
 * secret. Records signed before `algorithm` was persisted are HMAC.
 */
export const verifySignedPodPayload = (
  signed: SignedProofOfDeliveryPayload | null | undefined,
  options: VerifySignedPodPayloadOptions = {},
): boolean => {
  if (!signed || !isProofOfDeliveryPayload(signed.payload)) return false;
  if (signed.canonicalPayload !== canonicalizePodPayload(signed.payload)) return false;
  if (!isNonEmptyString(signed.signature)) return false;

  const algorithm = signed.algorithm ?? 'hmac-sha256';
  if (algorithm === 'ed25519') {
    if (!isNonEmptyString(signed.publicKey)) return false;
    if (options.expectedPublicKey && options.expectedPublicKey !== signed.publicKey) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signed.signature)) return false;
    const signature = Buffer.from(signed.signature, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== signed.signature) return false;
    try {
      return Keypair.fromPublicKey(signed.publicKey).verify(
        Buffer.from(signed.canonicalPayload, 'utf8'),
        signature,
      );
    } catch {
      return false;
    }
  }
  if (algorithm === 'hmac-sha256') {
    const secret = options.hmacSecret ?? env.POD_ATTESTATION_SECRET;
    if (!secret || !/^[0-9a-f]{64}$/.test(signed.signature)) return false;
    const expected = crypto.createHmac('sha256', secret).update(signed.canonicalPayload).digest();
    const actual = Buffer.from(signed.signature, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  return false;
};

export interface ProofShareRequester {
  id: string;
  role: string;
}

export interface SharedProofView {
  deliveryId: string;
  imageUrl: string;
  mimeType: string;
  contentHash: string;
  payload: Record<string, unknown>;
  signature: string;
  signedAt: string;
}

// ─── Service ───────────────────────────────────────────────────────────────────

type AttestationSigner =
  | { algorithm: 'ed25519'; keypair: Keypair }
  | { algorithm: 'hmac-sha256'; secret: string };

export class ProofOfDeliveryService {
  constructor(private readonly options: ProofOfDeliveryServiceOptions = {}) {}
  private readonly shareSignature = (
    shareId: string,
    deliveryId: string,
    expires: number,
  ): string =>
    crypto
      .createHmac('sha256', env.POD_ATTESTATION_SECRET)
      .update(`${shareId}.${deliveryId}.${expires}`)
      .digest('hex');

  private assertCanShare(delivery: IDelivery, requester: ProofShareRequester): void {
    if (requester.role === UserRole.ADMIN) return;

    const participants = [
      delivery.userId,
      delivery.driverId,
      delivery.sender ? String(delivery.sender) : undefined,
      delivery.recipient ? String(delivery.recipient) : undefined,
    ];
    if (!participants.includes(requester.id)) {
      throw new AppError(
        'You are not allowed to share this delivery proof.',
        StatusCodes.FORBIDDEN,
      );
    }
  }

  private readVerifiedPayload(delivery: IDelivery): Record<string, unknown> {
    const proof = delivery.proofOfDelivery;
    if (!proof?.signedPayload || !this.verifySignedPayload(proof)) {
      throw new AppError('A verified proof of delivery is required.', StatusCodes.CONFLICT);
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(proof.signedPayload.canonicalPayload) as Record<string, unknown>;
    } catch {
      throw new AppError('The proof-of-delivery payload is invalid.', StatusCodes.CONFLICT);
    }

    if (
      payload.deliveryId !== delivery.id ||
      payload.photoHash !== proof.contentHash ||
      payload.photoRef !== proof.storageKey
    ) {
      throw new AppError(
        'The proof-of-delivery payload does not match its stored evidence.',
        StatusCodes.CONFLICT,
      );
    }

    return payload;
  }

  async issueProofShareLink(
    deliveryId: string,
    requester: ProofShareRequester,
  ): Promise<{ url: string; expiresAt: Date }> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await Delivery.findById(deliveryId);
    if (!delivery) throw new AppError('Delivery not found.', StatusCodes.NOT_FOUND);

    this.assertCanShare(delivery, requester);
    this.readVerifiedPayload(delivery);

    const quotaUpdate = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        $or: [
          { proofShareCount: { $lt: env.POD_SHARE_MAX_LINKS_PER_DELIVERY } },
          { proofShareCount: { $exists: false } },
        ],
      },
      { $inc: { proofShareCount: 1 } },
      { new: true },
    );
    if (!quotaUpdate) {
      throw new AppError(
        'The share-link quota for this delivery has been reached.',
        StatusCodes.TOO_MANY_REQUESTS,
      );
    }

    const shareId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + env.POD_SHARE_TTL_SECONDS * 1000);

    try {
      await ProofShare.create({
        deliveryId: delivery._id,
        shareId,
        issuedBy: requester.id,
        expiresAt,
      });
    } catch (error) {
      await Delivery.updateOne({ _id: delivery._id }, { $inc: { proofShareCount: -1 } });
      throw error;
    }

    const expires = Math.floor(expiresAt.getTime() / 1000);
    const signature = this.shareSignature(shareId, delivery.id, expires);
    const query = new URLSearchParams({
      deliveryId: delivery.id,
      expires: String(expires),
      signature,
    });
    const baseUrl = env.APP_BASE_URL.replace(/\/$/, '');
    return {
      url: `${baseUrl}/api/v1/deliveries/proof/share/${shareId}?${query.toString()}`,
      expiresAt,
    };
  }

  async getSharedProof(input: {
    shareId: string;
    deliveryId: string;
    expires: string;
    signature: string;
  }): Promise<SharedProofView> {
    const expires = Number(input.expires);
    if (
      !Types.ObjectId.isValid(input.deliveryId) ||
      !Number.isSafeInteger(expires) ||
      !/^[a-f0-9]{64}$/i.test(input.signature)
    ) {
      throw new AppError('Invalid or expired proof share URL.', StatusCodes.NOT_FOUND);
    }

    const share = await ProofShare.findOne({
      shareId: input.shareId,
      deliveryId: input.deliveryId,
    });
    if (!share || share.revokedAt) {
      throw new AppError('This proof share link is unavailable.', StatusCodes.GONE);
    }

    const expected = this.shareSignature(input.shareId, input.deliveryId, expires);
    const actualBuffer = Buffer.from(input.signature, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    if (
      actualBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(actualBuffer, expectedBuffer) ||
      Math.floor(share.expiresAt.getTime() / 1000) !== expires
    ) {
      throw new AppError('Invalid or expired proof share URL.', StatusCodes.NOT_FOUND);
    }
    if (Date.now() >= share.expiresAt.getTime()) {
      throw new AppError('This proof share link has expired.', StatusCodes.GONE);
    }

    const delivery = await Delivery.findById(input.deliveryId).select('proofOfDelivery');
    if (!delivery?.proofOfDelivery) {
      throw new AppError('The shared proof is no longer available.', StatusCodes.GONE);
    }
    const payload = this.readVerifiedPayload(delivery);
    const proof = delivery.proofOfDelivery;
    const remainingSeconds = Math.max(
      1,
      Math.floor((share.expiresAt.getTime() - Date.now()) / 1000),
    );
    const imageUrl = await getStorageDriver().getReadUrl(proof.storageKey, remainingSeconds);

    return {
      deliveryId: delivery.id,
      imageUrl,
      mimeType: proof.mimeType,
      contentHash: proof.contentHash,
      payload,
      signature: proof.signedPayload!.signature,
      signedAt: proof.signedPayload!.signedAt.toISOString(),
    };
  }

  async revokeProofShareLink(
    deliveryId: string,
    shareId: string,
    requester: ProofShareRequester,
  ): Promise<void> {
    if (!Types.ObjectId.isValid(deliveryId)) {
      throw new AppError('Invalid delivery ID format.', StatusCodes.BAD_REQUEST);
    }
    const delivery = await Delivery.findById(deliveryId);
    if (!delivery) throw new AppError('Delivery not found.', StatusCodes.NOT_FOUND);
    this.assertCanShare(delivery, requester);

    const share = await ProofShare.findOne({ shareId, deliveryId: delivery._id });
    if (!share) throw new AppError('Proof share link not found.', StatusCodes.NOT_FOUND);
    if (!share.revokedAt) {
      share.revokedAt = new Date();
      await share.save();
    }
  }

  /**
   * Resolve the attestation signer from config. Fails closed with a clear
   * 503 rather than persisting an unsigned or weakly-signed proof.
   */
  private resolveSigner(): AttestationSigner {
    const signingKey = this.options.signingKey ?? env.POD_ATTESTATION_SIGNING_KEY;
    if (signingKey) {
      try {
        return { algorithm: 'ed25519', keypair: Keypair.fromSecret(signingKey) };
      } catch {
        throw new AppError(
          'Proof-of-delivery attestation is not configured: ' +
            'POD_ATTESTATION_SIGNING_KEY is not a valid Stellar secret seed.',
          StatusCodes.SERVICE_UNAVAILABLE,
        );
      }
    }
    const secret = this.options.hmacSecret ?? env.POD_ATTESTATION_SECRET;
    if (!secret) {
      throw new AppError(
        'Proof-of-delivery attestation is not configured: set ' +
          'POD_ATTESTATION_SIGNING_KEY or POD_ATTESTATION_SECRET.',
        StatusCodes.SERVICE_UNAVAILABLE,
      );
    }
    return { algorithm: 'hmac-sha256', secret };
  }

  /** Sign a canonical payload with the configured attestation key. */
  private signPayload(
    payload: ProofOfDeliveryPayload,
    signer: AttestationSigner,
    signedAt: Date,
  ): SignedProofOfDeliveryPayload {
    const canonicalPayload = canonicalizePodPayload(payload);
    if (signer.algorithm === 'ed25519') {
      return {
        payload,
        canonicalPayload,
        signature: signer.keypair.sign(Buffer.from(canonicalPayload, 'utf8')).toString('base64'),
        algorithm: 'ed25519',
        publicKey: signer.keypair.publicKey(),
        signedAt,
      };
    }
    return {
      payload,
      canonicalPayload,
      signature: crypto.createHmac('sha256', signer.secret).update(canonicalPayload).digest('hex'),
      algorithm: 'hmac-sha256',
      signedAt,
    };
  }

  /**
   * Validate, persist, and attach a proof-of-delivery image to a delivery,
   * together with its signed canonical payload.
   *
   * Business rules enforced here:
   *  - `deliveryId` must reference an existing, non-terminal delivery.
   *  - Only the driver assigned to the delivery (or an admin) may upload.
   *  - MIME type must be an accepted image type.
   *  - File size must not exceed `PROOF_OF_DELIVERY_MAX_SIZE_MB`.
   *  - Location, when supplied, must be a valid latitude/longitude pair.
   *
   * @throws {AppError} 400 — invalid id, location or unsupported file.
   * @throws {AppError} 403 — the uploader is not the delivery's assigned driver.
   * @throws {AppError} 404 — delivery not found.
   * @throws {AppError} 409 — delivery is already completed or cancelled.
   * @throws {AppError} 413 — file exceeds the configured size limit.
   * @throws {AppError} 415 — unsupported MIME type.
   * @throws {AppError} 503 — attestation key missing or invalid.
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

    // Validate location and attestation config before writing the image,
    // so a rejected upload never leaves an orphaned object behind.
    const signedAt = new Date();
    const payloadTemplate = buildPodPayload({
      deliveryId,
      driverId: uploadedBy,
      photoHash: computeProofContentHash(buffer),
      photoRef: `proof-of-delivery/${deliveryId}/${originalName}`,
      latitude: input.latitude,
      longitude: input.longitude,
      timestamp: signedAt,
    });
    const signer = this.resolveSigner();

    const driver = getStorageDriver();
    const stored = await driver.upload(buffer, payloadTemplate.photoRef, mimeType);

    // Bind the payload to the key the storage driver actually used.
    const payload = { ...payloadTemplate, photoRef: stored.key };
    const proofOfDelivery: IProofOfDelivery = {
      storageKey: stored.key,
      imageUrl: stored.url,
      storageDriver: env.UPLOAD_STORAGE_DRIVER,
      mimeType,
      sizeBytes,
      uploadedBy,
      uploadedAt: signedAt,
      contentHash: payload.photoHash,
      signedPayload: this.signPayload(payload, signer, signedAt),
    };

    delivery.proofOfDelivery = proofOfDelivery;
    await delivery.save();

    logger.info(
      `[ProofOfDeliveryService] Uploaded — delivery=${deliveryId} uploadedBy=${uploadedBy} ` +
        `key=${stored.key} sizeBytes=${sizeBytes} algorithm=${signer.algorithm}`,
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
   * Verify a stored proof record as a whole: the signed payload must
   * verify (pinned to the configured attestation key when one is set)
   * and must still describe this record — same photo hash, storage key,
   * driver and timestamps — so swapping the photo or metadata after
   * signing is detected, not just editing the payload itself.
   */
  verifySignedPayload(proof: IProofOfDelivery, expectedDeliveryId?: string): boolean {
    const signed = proof.signedPayload;
    if (!signed || !isProofOfDeliveryPayload(signed.payload)) return false;

    const { payload } = signed;
    if (expectedDeliveryId !== undefined && payload.deliveryId !== expectedDeliveryId) return false;
    if (payload.photoHash !== proof.contentHash) return false;
    if (payload.photoRef !== proof.storageKey) return false;
    if (payload.driverId !== proof.uploadedBy) return false;
    const timestamp = Date.parse(payload.timestamp);
    if (signed.signedAt && new Date(signed.signedAt).getTime() !== timestamp) return false;
    if (proof.uploadedAt && new Date(proof.uploadedAt).getTime() !== timestamp) return false;

    const options: VerifySignedPodPayloadOptions = {
      hmacSecret: this.options.hmacSecret ?? env.POD_ATTESTATION_SECRET,
    };
    const signingKey = this.options.signingKey ?? env.POD_ATTESTATION_SIGNING_KEY;
    if (signingKey && (signed.algorithm ?? 'hmac-sha256') === 'ed25519') {
      try {
        options.expectedPublicKey = Keypair.fromSecret(signingKey).publicKey();
      } catch {
        return false;
      }
    }
    return verifySignedPodPayload(signed, options);
  }

  /**
   * Verification view of a delivery's proof for third parties: the signed
   * payload as persisted, plus whether it verifies untampered.
   *
   * @throws {AppError} 400 — malformed delivery id.
   * @throws {AppError} 404 — delivery not found.
   */
  async verifyProofOfDelivery(deliveryId: string): Promise<ProofOfDeliveryVerification> {
    const proof = await this.getProofOfDelivery(deliveryId);
    if (!proof) {
      return { deliveryId, hasProofOfDelivery: false, verified: false, signedPayload: null };
    }
    return {
      deliveryId,
      hasProofOfDelivery: true,
      verified: this.verifySignedPayload(proof, deliveryId),
      algorithm: proof.signedPayload ? proof.signedPayload.algorithm ?? 'hmac-sha256' : undefined,
      publicKey: proof.signedPayload?.publicKey,
      signedPayload: proof.signedPayload ?? null,
    };
  }

  /**
   * Guard used before a delivery is marked completed or its escrow is
   * released: throws unless proof of delivery is on record and, when it
   * carries a signed payload, that payload still verifies for this
   * delivery. Proofs recorded before signed payloads existed have none;
   * they are allowed through (with a warning) rather than stranding
   * deliveries that can no longer re-upload, but every new upload signs.
   *
   * @throws {AppError} 422 — no proof on record, or its signature is invalid.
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

    if (!delivery.proofOfDelivery.signedPayload) {
      logger.warn(
        `[ProofOfDeliveryService] Legacy unsigned proof accepted — delivery=${deliveryId}`,
      );
      return;
    }
    if (!this.verifySignedPayload(delivery.proofOfDelivery, deliveryId)) {
      throw new AppError(
        'Proof of delivery signature is invalid; the signed payload does not ' +
          'verify for this delivery.',
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    }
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

    if (!this.verifySignedPayload(proof, deliveryId)) {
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

  // NOTE (merge with main's public proof sharing): main added an HMAC-only
  // verifySignedPayload duplicate; the #383 implementation above supersedes
  // it (Ed25519 + HMAC, optional delivery binding), and the share-link code
  // calls that same method, so shared Ed25519 proofs verify too.
}

export const proofOfDeliveryService = new ProofOfDeliveryService();
export default proofOfDeliveryService;
