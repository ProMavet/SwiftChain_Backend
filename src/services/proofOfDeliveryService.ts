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
import env from '../config/env';
import AppError from '../utils/AppError';
import logger from '../config/logger';
import crypto from 'crypto';
import ProofShare from '../models/ProofShare';
import { UserRole } from '../interfaces/IUser';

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

export class ProofOfDeliveryService {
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

    const contentHash = crypto.createHash('sha256').update(buffer).digest('hex');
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
}

export const proofOfDeliveryService = new ProofOfDeliveryService();
export default proofOfDeliveryService;
