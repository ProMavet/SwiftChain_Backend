/**
 * Proof-of-delivery content-hash integrity tests (issue #382).
 *
 * The photo hash is what the whole proof model rests on: the digest of the
 * uploaded bytes, the hash persisted on the delivery, the `photoHash` inside
 * the signed payload, and the value asserted by the on-chain attestation must
 * all be the same string. These tests pin that chain end to end:
 *
 *  - a deterministic fixture photo whose SHA-256 is a known answer;
 *  - tamper detection — a single flipped bit (or a tampered persisted hash /
 *    signature) must fail recomputation and must never be attested;
 *  - the attestation submission path against a fake RPC: success, transient
 *    failure then retry, and terminal failure dead-lettered to the DLQ.
 *
 * Persistence runs against a real in-process MongoDB, matching
 * `tests/proofOfDeliveryService.test.ts`. Only the storage driver (disk/S3)
 * and the attestation RPC client (Soroban network) are faked.
 */

import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { StatusCodes } from 'http-status-codes';
import Delivery, { DeliveryStatus } from '../../../src/models/Delivery';
import { DlqEntry, DlqStatus } from '../../../src/models/DlqEntry';
import { dlqService } from '../../../src/services/dlqService';
import {
  ProofOfDeliveryService,
  computeProofContentHash,
  verifyProofContentHash,
  type ProofAttestation,
  type ProofAttestationRpcClient,
  type ProofAttestationSubmission,
} from '../../../src/services/proofOfDeliveryService';

const mockUpload = jest.fn();

jest.mock('../../../src/services/storage.service', () => ({
  getStorageDriver: jest.fn(() => ({ upload: mockUpload })),
}));

jest.mock('../../../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

// ─── Fixture ───────────────────────────────────────────────────────────────────

/**
 * Deterministic "photo" payload: JPEG SOI/APP0 markers around a fixed label,
 * closed by the EOI marker. Its SHA-256 is pinned as a known answer so a
 * change to the hashing scheme (algorithm, encoding, truncation) fails here
 * even if every internal comparison still agrees with itself.
 */
const FIXTURE_PHOTO = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('swiftchain-proof-of-delivery-fixture-v1', 'utf8'),
  Buffer.from([0xff, 0xd9]),
]);
const FIXTURE_SHA256 = '89b1a9eb18d40fc29db9581ef9d73f5017c28511eb519c3d15809b89544f1b1e';

/** Copy of `buffer` with a single bit flipped at `byteIndex`. */
const bitFlip = (buffer: Buffer, byteIndex: number): Buffer => {
  const copy = Buffer.from(buffer);
  copy[byteIndex] ^= 0x01;
  return copy;
};

// ─── Fake attestation RPC ──────────────────────────────────────────────────────

type RpcOutcome = ProofAttestationSubmission | Error;

/**
 * Scripted fake for the attestation RPC seam. Each call consumes the next
 * outcome: an `Error` is thrown, anything else is returned as the confirmed
 * submission. Every attestation received is recorded so tests can assert the
 * exact hash that would have been asserted on-chain.
 */
class FakeAttestationRpc implements ProofAttestationRpcClient {
  readonly received: ProofAttestation[] = [];

  constructor(private readonly outcomes: RpcOutcome[]) {}

  async submitAttestation(attestation: ProofAttestation): Promise<ProofAttestationSubmission> {
    this.received.push(attestation);
    const outcome = this.outcomes.shift();
    if (!outcome) throw new Error('FakeAttestationRpc: no scripted outcome left');
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }
}

/** Error carrying an HTTP status, as the Soroban RPC transport surfaces it. */
const rpcHttpError = (status: number, message: string): Error =>
  Object.assign(new Error(message), { status });

// ─── Setup ─────────────────────────────────────────────────────────────────────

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
  jest.restoreAllMocks();
  await Delivery.deleteMany({});
  await DlqEntry.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const createDelivery = async (): Promise<InstanceType<typeof Delivery>> =>
  Delivery.create({
    driverId: 'driver-1',
    status: DeliveryStatus.IN_PROGRESS,
    trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
  });

/** Create a delivery and upload the fixture photo as its proof. */
const uploadFixture = async (): Promise<InstanceType<typeof Delivery>> => {
  const delivery = await createDelivery();
  await service.uploadProofOfDelivery({
    deliveryId: delivery.id,
    uploadedBy: 'driver-1',
    originalName: 'fixture.jpg',
    mimeType: 'image/jpeg',
    buffer: FIXTURE_PHOTO,
    sizeBytes: FIXTURE_PHOTO.length,
    latitude: 6.5244,
    longitude: 3.3792,
  });
  return delivery;
};

/** Assert that a promise rejects with an AppError carrying the given status. */
const expectAppError = async (promise: Promise<unknown>, statusCode: number): Promise<void> => {
  await expect(promise).rejects.toMatchObject({ statusCode });
};

// ─── Hash computation & persistence ────────────────────────────────────────────

describe('proof-of-delivery content hash', () => {
  it('computes the known-answer SHA-256 of the fixture photo', () => {
    expect(computeProofContentHash(FIXTURE_PHOTO)).toBe(FIXTURE_SHA256);
    // Independent recomputation, not via the helper under test.
    expect(crypto.createHash('sha256').update(FIXTURE_PHOTO).digest('hex')).toBe(FIXTURE_SHA256);
  });

  it('persists a hash matching the fixture, the stored bytes, and the signed payload', async () => {
    const delivery = await uploadFixture();

    // The bytes handed to storage are exactly the fixture bytes, and their
    // digest is the pinned hash — the stored file and its hash agree.
    expect(mockUpload).toHaveBeenCalledTimes(1);
    const [storedBuffer, storedKey] = mockUpload.mock.calls[0] as [Buffer, string, string];
    expect(storedBuffer.equals(FIXTURE_PHOTO)).toBe(true);
    expect(computeProofContentHash(storedBuffer)).toBe(FIXTURE_SHA256);

    const persisted = await Delivery.findById(delivery.id).lean();
    const proof = persisted?.proofOfDelivery;
    expect(proof?.contentHash).toBe(FIXTURE_SHA256);
    expect(proof?.storageKey).toBe(storedKey);
    expect(proof?.sizeBytes).toBe(FIXTURE_PHOTO.length);

    // The signed payload asserts the same hash, in both its parsed and
    // canonical (signed) forms, and the signature verifies.
    expect(proof?.signedPayload?.payload).toMatchObject({
      schema: 'swiftchain.pod.v1',
      deliveryId: delivery.id,
      driverId: 'driver-1',
      photoHash: FIXTURE_SHA256,
      photoRef: storedKey,
    });
    const canonical = JSON.parse(proof?.signedPayload?.canonicalPayload ?? '{}') as {
      photoHash?: string;
    };
    expect(canonical.photoHash).toBe(FIXTURE_SHA256);
    expect(proof && service.verifySignedPayload(proof)).toBe(true);
    expect(verifyProofContentHash(FIXTURE_PHOTO, proof?.contentHash ?? '')).toBe(true);
  });

  it('builds an attestation asserting exactly the persisted fixture hash', async () => {
    const delivery = await uploadFixture();

    const attestation = await service.buildAttestation(delivery.id);

    expect(attestation).toMatchObject({
      type: 'proof_of_delivery_attestation',
      schema: 'swiftchain.pod.v1',
      deliveryId: delivery.id,
      driverId: 'driver-1',
      photoHash: FIXTURE_SHA256,
      photoRef: `proof-of-delivery/${delivery.id}/fixture.jpg`,
    });
    expect(attestation.canonicalPayload).toContain(FIXTURE_SHA256);
    expect(attestation.signature).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ─── Tamper detection ──────────────────────────────────────────────────────────

describe('tampered content', () => {
  it.each([0, 10, FIXTURE_PHOTO.length - 1])(
    'fails recomputation when one bit is flipped at byte %i',
    (byteIndex) => {
      const tampered = bitFlip(FIXTURE_PHOTO, byteIndex);

      expect(computeProofContentHash(tampered)).not.toBe(FIXTURE_SHA256);
      expect(verifyProofContentHash(tampered, FIXTURE_SHA256)).toBe(false);
      // The untouched fixture still verifies — the failure is the tampering,
      // not the comparison itself.
      expect(verifyProofContentHash(FIXTURE_PHOTO, FIXTURE_SHA256)).toBe(true);
    },
  );

  it('fails closed on a malformed expected hash and accepts upper-case hex', () => {
    expect(verifyProofContentHash(FIXTURE_PHOTO, '')).toBe(false);
    expect(verifyProofContentHash(FIXTURE_PHOTO, 'not-a-hash')).toBe(false);
    expect(verifyProofContentHash(FIXTURE_PHOTO, FIXTURE_SHA256.slice(0, 63))).toBe(false);
    expect(verifyProofContentHash(FIXTURE_PHOTO, FIXTURE_SHA256.toUpperCase())).toBe(true);
  });

  it('refuses to attest when the persisted content hash was tampered with', async () => {
    const delivery = await uploadFixture();
    const tamperedHash = computeProofContentHash(bitFlip(FIXTURE_PHOTO, 0));
    await Delivery.updateOne(
      { _id: delivery.id },
      { $set: { 'proofOfDelivery.contentHash': tamperedHash } },
    );

    const rpc = new FakeAttestationRpc([{ transactionHash: 'tx-should-not-happen' }]);
    await expectAppError(
      service.submitAttestation(delivery.id, rpc),
      StatusCodes.UNPROCESSABLE_ENTITY,
    );
    expect(rpc.received).toHaveLength(0);
    expect(await DlqEntry.countDocuments()).toBe(0);
  });

  it('refuses to attest when the signed payload was tampered with', async () => {
    const delivery = await uploadFixture();
    const persisted = await Delivery.findById(delivery.id);
    const proof = persisted?.proofOfDelivery;
    if (!persisted || !proof?.signedPayload) throw new Error('fixture proof missing');

    // Rewrite the attested hash inside the canonical payload without
    // re-signing: signature verification must catch it.
    proof.signedPayload.canonicalPayload = proof.signedPayload.canonicalPayload.replace(
      FIXTURE_SHA256,
      computeProofContentHash(bitFlip(FIXTURE_PHOTO, 1)),
    );
    persisted.markModified('proofOfDelivery');
    await persisted.save();

    expect(service.verifySignedPayload(proof)).toBe(false);
    await expectAppError(service.buildAttestation(delivery.id), StatusCodes.UNPROCESSABLE_ENTITY);
  });

  it('rejects attestation for malformed, unknown, and proof-less deliveries', async () => {
    await expectAppError(service.buildAttestation('not-an-object-id'), StatusCodes.BAD_REQUEST);
    await expectAppError(
      service.buildAttestation(new Types.ObjectId().toHexString()),
      StatusCodes.NOT_FOUND,
    );

    const noProof = await createDelivery();
    await expectAppError(service.buildAttestation(noProof.id), StatusCodes.UNPROCESSABLE_ENTITY);

    const unsigned = await Delivery.create({
      driverId: 'driver-1',
      status: DeliveryStatus.IN_PROGRESS,
      trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-10)}`,
      proofOfDelivery: {
        storageKey: 'proof-of-delivery/unsigned.jpg',
        imageUrl: 'https://cdn.example.com/proof-of-delivery/unsigned.jpg',
        storageDriver: 'local',
        mimeType: 'image/jpeg',
        sizeBytes: FIXTURE_PHOTO.length,
        uploadedBy: 'driver-1',
        uploadedAt: new Date(),
        contentHash: FIXTURE_SHA256,
      },
    });
    await expectAppError(service.buildAttestation(unsigned.id), StatusCodes.UNPROCESSABLE_ENTITY);
  });
});

// ─── Attestation submission via fake RPC ───────────────────────────────────────

describe('attestation submission (fake RPC)', () => {
  const fastRetry = { baseDelayMs: 1, maxDelayMs: 2 };

  it('submits the persisted hash on-chain and reports the confirmed transaction', async () => {
    const delivery = await uploadFixture();
    const rpc = new FakeAttestationRpc([{ transactionHash: 'tx-attested', ledger: 4242 }]);

    const result = await service.submitAttestation(delivery.id, rpc, fastRetry);

    expect(result).toMatchObject({ transactionHash: 'tx-attested', ledger: 4242, attempts: 1 });
    expect(result.attestation.photoHash).toBe(FIXTURE_SHA256);
    expect(rpc.received).toHaveLength(1);
    expect(rpc.received[0].photoHash).toBe(FIXTURE_SHA256);
    expect(rpc.received[0].deliveryId).toBe(delivery.id);
    expect(await DlqEntry.countDocuments()).toBe(0);
  });

  it('retries transient RPC failures and succeeds with the same attestation', async () => {
    const delivery = await uploadFixture();
    const rpc = new FakeAttestationRpc([
      rpcHttpError(429, 'too many requests'),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      { transactionHash: 'tx-after-retry', ledger: 4243 },
    ]);

    const result = await service.submitAttestation(delivery.id, rpc, {
      ...fastRetry,
      maxAttempts: 3,
    });

    expect(result).toMatchObject({ transactionHash: 'tx-after-retry', attempts: 3 });
    expect(rpc.received).toHaveLength(3);
    // Every attempt asserts the identical attestation — a retry must never
    // drift to a different hash.
    for (const received of rpc.received) {
      expect(received).toBe(rpc.received[0]);
      expect(received.photoHash).toBe(FIXTURE_SHA256);
    }
    expect(await DlqEntry.countDocuments()).toBe(0);
  });

  it('dead-letters the attestation after transient failures exhaust retries', async () => {
    const delivery = await uploadFixture();
    const rpc = new FakeAttestationRpc([
      rpcHttpError(503, 'service unavailable'),
      rpcHttpError(503, 'service unavailable'),
      rpcHttpError(503, 'service unavailable'),
    ]);

    await expectAppError(
      service.submitAttestation(delivery.id, rpc, { ...fastRetry, maxAttempts: 3 }),
      StatusCodes.BAD_GATEWAY,
    );
    expect(rpc.received).toHaveLength(3);

    const entries = await DlqEntry.find({}).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: DlqStatus.PENDING,
      retryCount: 0,
      errorReason: 'service unavailable',
    });
    expect(entries[0].payload).toMatchObject({
      type: 'proof_of_delivery_attestation',
      deliveryId: delivery.id,
      photoHash: FIXTURE_SHA256,
    });
  });

  it('does not retry a deterministic RPC failure, but still dead-letters it', async () => {
    const delivery = await uploadFixture();
    const rpc = new FakeAttestationRpc([
      rpcHttpError(400, 'invalid attestation'),
      { transactionHash: 'tx-should-not-happen' },
    ]);

    await expectAppError(
      service.submitAttestation(delivery.id, rpc, { ...fastRetry, maxAttempts: 3 }),
      StatusCodes.BAD_GATEWAY,
    );
    expect(rpc.received).toHaveLength(1);

    const entries = await DlqEntry.find({}).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0].errorReason).toBe('invalid attestation');
    expect(entries[0].payload.photoHash).toBe(FIXTURE_SHA256);
  });

  it('dead-letters a submission the RPC confirms without a transaction hash', async () => {
    const delivery = await uploadFixture();
    const rpc = new FakeAttestationRpc([{ transactionHash: '' }]);

    await expectAppError(
      service.submitAttestation(delivery.id, rpc, { ...fastRetry, maxAttempts: 3 }),
      StatusCodes.BAD_GATEWAY,
    );
    expect(rpc.received).toHaveLength(1);

    const entries = await DlqEntry.find({}).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0].errorReason).toContain('no transaction hash');
  });

  it('still surfaces the submission failure when dead-lettering itself fails', async () => {
    const delivery = await uploadFixture();
    jest.spyOn(dlqService, 'addEntry').mockRejectedValueOnce(new Error('mongo unavailable'));
    const rpc = new FakeAttestationRpc([rpcHttpError(400, 'invalid attestation')]);

    await expect(service.submitAttestation(delivery.id, rpc, fastRetry)).rejects.toMatchObject({
      statusCode: StatusCodes.BAD_GATEWAY,
      message: expect.stringContaining('invalid attestation'),
    });
    expect(await DlqEntry.countDocuments()).toBe(0);
  });

  it('refuses to replay an attestation DLQ entry as an escrow submission', async () => {
    const delivery = await uploadFixture();
    const rpc = new FakeAttestationRpc([rpcHttpError(400, 'invalid attestation')]);
    await expectAppError(
      service.submitAttestation(delivery.id, rpc, fastRetry),
      StatusCodes.BAD_GATEWAY,
    );

    const [entry] = await DlqEntry.find({}).lean();
    await expectAppError(
      dlqService.retryEntry(String(entry._id)),
      StatusCodes.INTERNAL_SERVER_ERROR,
    );

    const reloaded = await DlqEntry.findById(entry._id).lean();
    expect(reloaded?.status).toBe(DlqStatus.PENDING);
    expect(reloaded?.retryCount).toBe(1);
    expect(reloaded?.errorReason).toContain('cannot be replayed from the DLQ');
    expect(reloaded?.payload.photoHash).toBe(FIXTURE_SHA256);
  });
});

// ─── Proof lookup / guard (hash-bearing record) ────────────────────────────────

describe('persisted proof lookup', () => {
  it('returns the hash-bearing proof and satisfies the completion guard', async () => {
    const delivery = await uploadFixture();

    const proof = await service.getProofOfDelivery(delivery.id);
    expect(proof?.contentHash).toBe(FIXTURE_SHA256);
    await expect(service.assertProofOfDeliveryExists(delivery.id)).resolves.toBeUndefined();
  });

  it('reports missing proof through the lookup and the guard', async () => {
    const delivery = await createDelivery();

    expect(await service.getProofOfDelivery(delivery.id)).toBeNull();
    await expectAppError(
      service.assertProofOfDeliveryExists(delivery.id),
      StatusCodes.UNPROCESSABLE_ENTITY,
    );
    await expectAppError(service.getProofOfDelivery('bad-id'), StatusCodes.BAD_REQUEST);
    await expectAppError(service.assertProofOfDeliveryExists('bad-id'), StatusCodes.BAD_REQUEST);
  });
});
