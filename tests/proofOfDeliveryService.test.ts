/**
 * Unit tests for ProofOfDeliveryService.
 *
 * Persistence runs against a real in-process MongoDB so the stored proof
 * metadata and the escrow-release guard are checked against actual documents.
 * Only the storage driver is replaced, since it talks to local disk or S3.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { Keypair } from '@stellar/stellar-sdk';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../src/models/Delivery';
import ProofShare from '../src/models/ProofShare';
import env from '../src/config/env';
import {
  ProofOfDeliveryService,
  UploadProofOfDeliveryInput,
  buildPodPayload,
  canonicalizePodPayload,
  verifySignedPodPayload,
} from '../src/services/proofOfDeliveryService';

const mockUpload = jest.fn();

jest.mock('../src/services/storage.service', () => ({
  getStorageDriver: jest.fn(() => ({
    upload: mockUpload,
    getReadUrl: jest.fn(
      async (_key: string, _expiresInSeconds: number) => 'https://cdn.example.com/proof.jpg',
    ),
  })),
}));

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let service: ProofOfDeliveryService;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  service = new ProofOfDeliveryService();
}, 120_000);

beforeEach(() => {
  mockUpload.mockReset();
  mockUpload.mockImplementation(async (_buffer: Buffer, key: string) => ({
    key,
    url: `https://cdn.example.com/${key}`,
  }));
});

afterEach(async () => {
  await Delivery.deleteMany({});
  await ProofShare.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const MAX_BYTES = env.PROOF_OF_DELIVERY_MAX_SIZE_MB * 1024 * 1024;

const createDelivery = async (
  overrides: Partial<{ driverId: string; status: DeliveryStatus }> = {},
): Promise<InstanceType<typeof Delivery>> => {
  return Delivery.create({
    driverId: overrides.driverId,
    status: overrides.status ?? DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
  });
};

const uploadInput = (
  deliveryId: string,
  overrides: Partial<{
    uploadedBy: string;
    mimeType: string;
    sizeBytes: number;
    originalName: string;
    latitude: number;
    longitude: number;
  }> = {},
): UploadProofOfDeliveryInput => ({
  deliveryId,
  uploadedBy: overrides.uploadedBy ?? 'driver-1',
  originalName: overrides.originalName ?? 'photo.jpg',
  mimeType: overrides.mimeType ?? 'image/jpeg',
  buffer: Buffer.from('image-bytes'),
  sizeBytes: overrides.sizeBytes ?? 1024,
  latitude: overrides.latitude,
  longitude: overrides.longitude,
});

/** Assert that a promise rejects with an AppError carrying the given status. */
const expectAppError = async (promise: Promise<unknown>, statusCode: number): Promise<void> => {
  await expect(promise).rejects.toMatchObject({ statusCode });
};

describe('ProofOfDeliveryService', () => {
  describe('MIME type allow-list', () => {
    it.each(['image/jpeg', 'image/png', 'image/webp'])('accepts %s uploads', async (mimeType) => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      const updated = await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { mimeType, originalName: 'proof' }),
      );

      expect(updated.proofOfDelivery?.mimeType).toBe(mimeType);
      expect(mockUpload).toHaveBeenCalledTimes(1);
    });

    it.each(['image/gif', 'application/pdf', 'text/html', 'image/svg+xml'])(
      'rejects %s with 415',
      async (mimeType) => {
        const delivery = await createDelivery({ driverId: 'driver-1' });

        await expectAppError(
          service.uploadProofOfDelivery(uploadInput(delivery.id, { mimeType })),
          StatusCodes.UNSUPPORTED_MEDIA_TYPE,
        );
        expect(mockUpload).not.toHaveBeenCalled();
      },
    );
  });

  describe('size cap', () => {
    it('accepts a file exactly at the configured maximum', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      const updated = await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { sizeBytes: MAX_BYTES }),
      );

      expect(updated.proofOfDelivery?.sizeBytes).toBe(MAX_BYTES);
    });

    it('rejects a file one byte over the configured maximum with 413', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(delivery.id, { sizeBytes: MAX_BYTES + 1 })),
        StatusCodes.REQUEST_TOO_LONG,
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  describe('upload', () => {
    it('stores the file under a delivery-scoped key and persists proof metadata', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      const updated = await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { originalName: 'front-door.png', mimeType: 'image/png' }),
      );

      const expectedKey = `proof-of-delivery/${delivery.id}/front-door.png`;
      expect(mockUpload).toHaveBeenCalledWith(expect.any(Buffer), expectedKey, 'image/png');

      const persisted = await Delivery.findById(delivery.id).lean();
      expect(persisted?.proofOfDelivery).toMatchObject({
        storageKey: expectedKey,
        imageUrl: `https://cdn.example.com/${expectedKey}`,
        storageDriver: env.UPLOAD_STORAGE_DRIVER,
        mimeType: 'image/png',
        sizeBytes: 1024,
        uploadedBy: 'driver-1',
      });
      expect(persisted?.proofOfDelivery?.uploadedAt).toBeInstanceOf(Date);
      expect(updated.id).toBe(delivery.id);
    });

    it('replaces an existing proof when the driver uploads again', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id, { originalName: 'first.jpg' }));

      await service.uploadProofOfDelivery(uploadInput(delivery.id, { originalName: 'second.jpg' }));

      const persisted = await Delivery.findById(delivery.id).lean();
      expect(persisted?.proofOfDelivery?.storageKey).toContain('second.jpg');
    });
  });

  describe('authorization', () => {
    it('rejects an uploader who is not the assigned driver with 403', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(delivery.id, { uploadedBy: 'driver-2' })),
        StatusCodes.FORBIDDEN,
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  describe('delivery state and lookup errors', () => {
    it.each([DeliveryStatus.COMPLETED, DeliveryStatus.CANCELLED])(
      'rejects uploads for a %s delivery with 409',
      async (status) => {
        const delivery = await createDelivery({ driverId: 'driver-1', status });

        await expectAppError(
          service.uploadProofOfDelivery(uploadInput(delivery.id)),
          StatusCodes.CONFLICT,
        );
      },
    );

    it('returns 400 for a malformed delivery id', async () => {
      await expectAppError(
        service.uploadProofOfDelivery(uploadInput('not-an-object-id')),
        StatusCodes.BAD_REQUEST,
      );
    });

    it('returns 404 when the delivery does not exist', async () => {
      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(new Types.ObjectId().toHexString())),
        StatusCodes.NOT_FOUND,
      );
    });
  });

  describe('getProofOfDelivery', () => {
    it('returns null when no proof has been uploaded', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      expect(await service.getProofOfDelivery(delivery.id)).toBeNull();
    });

    it('returns the stored proof record', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));

      const proof = await service.getProofOfDelivery(delivery.id);

      expect(proof?.uploadedBy).toBe('driver-1');
    });

    it('returns 400 for a malformed id and 404 for an unknown delivery', async () => {
      await expectAppError(service.getProofOfDelivery('bad-id'), StatusCodes.BAD_REQUEST);
      await expectAppError(
        service.getProofOfDelivery(new Types.ObjectId().toHexString()),
        StatusCodes.NOT_FOUND,
      );
    });
  });

  describe('public proof sharing', () => {
    const participant = { id: 'driver-1', role: 'driver' };

    const issueShare = async (
      deliveryId: string,
    ): Promise<{ shareId: string; deliveryId: string; expires: string; signature: string }> => {
      const link = await service.issueProofShareLink(deliveryId, participant);
      const url = new URL(link.url);
      return {
        shareId: url.pathname.split('/').pop()!,
        deliveryId: url.searchParams.get('deliveryId')!,
        expires: url.searchParams.get('expires')!,
        signature: url.searchParams.get('signature')!,
      };
    };

    it('issues a public link that returns the database-backed verified proof', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      const updated = await service.uploadProofOfDelivery(uploadInput(delivery.id));

      const link = await issueShare(delivery.id);
      const sharedProof = await service.getSharedProof(link);

      expect(sharedProof).toMatchObject({
        deliveryId: delivery.id,
        contentHash: updated.proofOfDelivery?.contentHash,
        payload: { deliveryId: delivery.id, photoHash: updated.proofOfDelivery?.contentHash },
      });
    });

    it('rejects tampered signatures and expired links', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      const link = await issueShare(delivery.id);

      await expectAppError(
        service.getSharedProof({ ...link, signature: `${link.signature.slice(0, -1)}0` }),
        StatusCodes.NOT_FOUND,
      );
      await ProofShare.updateOne({ shareId: link.shareId }, { $set: { expiresAt: new Date(0) } });
      const expiredSignature = crypto
        .createHmac('sha256', env.POD_ATTESTATION_SECRET)
        .update(`${link.shareId}.${link.deliveryId}.0`)
        .digest('hex');
      await expectAppError(
        service.getSharedProof({ ...link, expires: '0', signature: expiredSignature }),
        StatusCodes.GONE,
      );
    });

    it('revokes an issued link and enforces participant authorization', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      const link = await issueShare(delivery.id);

      await expectAppError(
        service.revokeProofShareLink(delivery.id, link.shareId, { id: 'outsider', role: 'user' }),
        StatusCodes.FORBIDDEN,
      );
      await service.revokeProofShareLink(delivery.id, link.shareId, participant);
      await expectAppError(service.getSharedProof(link), StatusCodes.GONE);
    });

    it('allows admins and enforces the per-delivery issuance quota', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      await service.issueProofShareLink(delivery.id, { id: 'admin-1', role: 'admin' });

      for (let count = 1; count < env.POD_SHARE_MAX_LINKS_PER_DELIVERY; count += 1) {
        await service.issueProofShareLink(delivery.id, participant);
      }
      await expectAppError(
        service.issueProofShareLink(delivery.id, participant),
        StatusCodes.TOO_MANY_REQUESTS,
      );
    });
  });

  describe('assertProofOfDeliveryExists (escrow release guard)', () => {
    it('passes when proof of delivery is on record', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));

      await expect(service.assertProofOfDeliveryExists(delivery.id)).resolves.toBeUndefined();
    });

    it('throws 422 when no proof has been uploaded', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.assertProofOfDeliveryExists(delivery.id),
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    });

    it('throws 422 when the delivery does not exist', async () => {
      await expectAppError(
        service.assertProofOfDeliveryExists(new Types.ObjectId().toHexString()),
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    });

    it('throws 400 for a malformed id', async () => {
      await expectAppError(
        service.assertProofOfDeliveryExists('not-valid'),
        StatusCodes.BAD_REQUEST,
      );
    });
  });

  describe('signed payload', () => {
    it('persists a canonical signed payload binding delivery, driver, photo, location and time', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { latitude: 6.5244, longitude: 3.3792 }),
      );

      const proof = await service.getProofOfDelivery(delivery.id);
      const photoHash = crypto.createHash('sha256').update('image-bytes').digest('hex');
      expect(proof?.contentHash).toBe(photoHash);
      expect(proof?.signedPayload?.algorithm).toBe('hmac-sha256');
      expect(proof?.signedPayload?.payload).toEqual({
        schema: 'swiftchain.pod.v1',
        deliveryId: delivery.id,
        driverId: 'driver-1',
        photoHash,
        photoRef: `proof-of-delivery/${delivery.id}/photo.jpg`,
        latitude: 6.5244,
        longitude: 3.3792,
        timestamp: proof?.signedPayload?.payload.timestamp,
      });
      expect(proof?.signedPayload?.canonicalPayload).toBe(
        canonicalizePodPayload(proof!.signedPayload!.payload),
      );
      expect(service.verifySignedPayload(proof!, delivery.id)).toBe(true);
      expect(
        verifySignedPodPayload(proof!.signedPayload, {
          hmacSecret: env.POD_ATTESTATION_SECRET,
        }),
      ).toBe(true);
      expect(
        verifySignedPodPayload(proof!.signedPayload, { hmacSecret: 'a-different-secret-value' }),
      ).toBe(false);
    });

    it('signs null coordinates when the upload carries no location fix', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await service.uploadProofOfDelivery(uploadInput(delivery.id));

      const proof = await service.getProofOfDelivery(delivery.id);
      expect(proof?.signedPayload?.payload.latitude).toBeNull();
      expect(proof?.signedPayload?.payload.longitude).toBeNull();
      expect(service.verifySignedPayload(proof!, delivery.id)).toBe(true);
    });

    it('keeps the v1 payload schema and canonical form stable', () => {
      const payload = buildPodPayload({
        deliveryId: 'delivery-123',
        driverId: 'driver-9',
        photoHash: 'a'.repeat(64),
        photoRef: 'proof-of-delivery/delivery-123/photo.jpg',
        latitude: 6.5244,
        longitude: 3.3792,
        timestamp: new Date('2026-12-20T05:40:42.000Z'),
      });

      expect(Object.keys(payload)).toEqual([
        'schema',
        'deliveryId',
        'driverId',
        'photoHash',
        'photoRef',
        'latitude',
        'longitude',
        'timestamp',
      ]);
      expect(canonicalizePodPayload(payload)).toBe(
        '{"schema":"swiftchain.pod.v1","deliveryId":"delivery-123","driverId":"driver-9",' +
          `"photoHash":"${'a'.repeat(64)}","photoRef":"proof-of-delivery/delivery-123/photo.jpg",` +
          '"latitude":6.5244,"longitude":3.3792,"timestamp":"2026-12-20T05:40:42.000Z"}',
      );
    });

    it('detects tampering with the payload, canonical string, signature or proof record', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(
        uploadInput(delivery.id, { latitude: 6.5244, longitude: 3.3792 }),
      );
      const proof = await service.getProofOfDelivery(delivery.id);
      // Round-trip through JSON the way a third party receiving the API
      // response would hold it.
      const clone = (): NonNullable<typeof proof> =>
        JSON.parse(JSON.stringify(proof)) as NonNullable<typeof proof>;
      expect(service.verifySignedPayload(clone(), delivery.id)).toBe(true);

      const tamperings: Array<(candidate: NonNullable<typeof proof>) => void> = [
        // Payload object edited, canonical string and signature untouched:
        // the pre-existing verifier missed this.
        (c): void => {
          c.signedPayload!.payload.photoHash = 'b'.repeat(64);
        },
        (c): void => {
          c.signedPayload!.payload.latitude = 0;
        },
        (c): void => {
          c.signedPayload!.payload.driverId = 'driver-2';
        },
        (c): void => {
          c.signedPayload!.payload.timestamp = '2026-01-01T00:00:00.000Z';
        },
        (c): void => {
          c.signedPayload!.canonicalPayload = c.signedPayload!.canonicalPayload.replace(
            'driver-1',
            'driver-2',
          );
        },
        (c): void => {
          c.signedPayload!.signature = '0'.repeat(64);
        },
        // Proof record swapped around an untouched signed payload.
        (c): void => {
          c.contentHash = 'c'.repeat(64);
        },
        (c): void => {
          c.storageKey = 'proof-of-delivery/other/photo.jpg';
        },
        (c): void => {
          c.uploadedBy = 'driver-2';
        },
      ];
      for (const tamper of tamperings) {
        const candidate = clone();
        tamper(candidate);
        expect(service.verifySignedPayload(candidate, delivery.id)).toBe(false);
      }

      // A genuine proof for another delivery does not verify for this one.
      expect(service.verifySignedPayload(clone(), new Types.ObjectId().toHexString())).toBe(false);
    });

    it('signs with Ed25519 when an attestation signing key is configured', async () => {
      const attestationKey = Keypair.random();
      const signingService = new ProofOfDeliveryService({
        signingKey: attestationKey.secret(),
      });
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await signingService.uploadProofOfDelivery(
        uploadInput(delivery.id, { latitude: 6.5244, longitude: 3.3792 }),
      );

      const proof = await signingService.getProofOfDelivery(delivery.id);
      expect(proof?.signedPayload?.algorithm).toBe('ed25519');
      expect(proof?.signedPayload?.publicKey).toBe(attestationKey.publicKey());
      // Third parties verify from the public key alone, no secret involved.
      expect(
        verifySignedPodPayload(proof!.signedPayload, {
          expectedPublicKey: attestationKey.publicKey(),
        }),
      ).toBe(true);
      expect(
        verifySignedPodPayload(proof!.signedPayload, {
          expectedPublicKey: Keypair.random().publicKey(),
        }),
      ).toBe(false);
      expect(signingService.verifySignedPayload(proof!, delivery.id)).toBe(true);

      // A payload re-signed with an attacker's key does not verify against
      // the configured attestation key, even with their public key embedded.
      const otherService = new ProofOfDeliveryService({
        signingKey: Keypair.random().secret(),
      });
      expect(otherService.verifySignedPayload(proof!, delivery.id)).toBe(false);

      const tampered = JSON.parse(JSON.stringify(proof)) as NonNullable<typeof proof>;
      tampered.signedPayload!.payload.longitude = 0;
      expect(
        verifySignedPodPayload(tampered.signedPayload, {
          expectedPublicKey: attestationKey.publicKey(),
        }),
      ).toBe(false);
    });

    it('fails closed with 503 when the attestation signing key is invalid', async () => {
      const brokenService = new ProofOfDeliveryService({ signingKey: 'not-a-stellar-secret' });
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        brokenService.uploadProofOfDelivery(uploadInput(delivery.id)),
        StatusCodes.SERVICE_UNAVAILABLE,
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it.each([
      [{ latitude: 91, longitude: 3.3792 }],
      [{ latitude: -91, longitude: 3.3792 }],
      [{ latitude: 6.5244, longitude: 181 }],
      [{ latitude: 6.5244, longitude: -181 }],
      [{ latitude: Number.NaN, longitude: 3.3792 }],
      [{ latitude: 6.5244 }],
      [{ longitude: 3.3792 }],
    ])('rejects invalid location %o with 400 before storing the image', async (location) => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expectAppError(
        service.uploadProofOfDelivery(uploadInput(delivery.id, location)),
        StatusCodes.BAD_REQUEST,
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('exposes a verification view for third parties', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });

      await expect(service.verifyProofOfDelivery(delivery.id)).resolves.toMatchObject({
        deliveryId: delivery.id,
        hasProofOfDelivery: false,
        verified: false,
        signedPayload: null,
      });

      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      const verification = await service.verifyProofOfDelivery(delivery.id);
      expect(verification.hasProofOfDelivery).toBe(true);
      expect(verification.verified).toBe(true);
      expect(verification.algorithm).toBe('hmac-sha256');
      expect(verification.signedPayload?.payload.deliveryId).toBe(delivery.id);
    });
  });

  describe('assertProofOfDeliveryExists (signed payload gate)', () => {
    it('throws 422 when the persisted signed payload has been tampered with', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await service.uploadProofOfDelivery(uploadInput(delivery.id));
      await Delivery.updateOne(
        { _id: delivery.id },
        { $set: { 'proofOfDelivery.signedPayload.payload.driverId': 'driver-2' } },
      );

      await expectAppError(
        service.assertProofOfDeliveryExists(delivery.id),
        StatusCodes.UNPROCESSABLE_ENTITY,
      );
    });

    it('still passes a legacy proof recorded before signed payloads existed', async () => {
      const delivery = await createDelivery({ driverId: 'driver-1' });
      await Delivery.updateOne(
        { _id: delivery.id },
        {
          $set: {
            proofOfDelivery: {
              storageKey: `proofs/${delivery.id}.jpg`,
              imageUrl: `https://cdn.example.com/proofs/${delivery.id}.jpg`,
              storageDriver: 'local',
              mimeType: 'image/jpeg',
              sizeBytes: 1024,
              uploadedBy: 'driver-1',
              uploadedAt: new Date(),
              contentHash: 'd'.repeat(64),
            },
          },
        },
      );

      await expect(service.assertProofOfDeliveryExists(delivery.id)).resolves.toBeUndefined();
    });
  });
});
