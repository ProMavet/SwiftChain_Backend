/**
 * Issue #380 — QR expiry policy and safe regeneration.
 *
 * Covers TTL config borders, verification expiry borders, renewal
 * invalidation with audit trail, regeneration only before verification,
 * and concurrent regeneration safety (exactly one winner).
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Delivery, { DeliveryStatus } from '../../../src/models/Delivery';
import AuditLog from '../../../src/models/AuditLog';
import { deliveryQrService } from '../../../src/services/deliveryQrService';
import {
  generateQrToken,
  getQrTokenTtlSeconds,
  hashQrToken,
  issueQrToken,
  verifyQrToken,
} from '../../../src/utils/qrToken';

let mongo: MongoMemoryServer;
const originalTtl = process.env.QR_TOKEN_TTL_SECONDS;
let counter = 0;

async function createDelivery(): Promise<string> {
  counter += 1;
  const delivery = await Delivery.create({
    status: DeliveryStatus.IN_PROGRESS,
    trackingNumber: `QR380-${counter}-${Date.now()}`,
  });
  return String(delivery._id);
}

async function storedTokenState(deliveryId: string): Promise<{
  handoffTokenHash?: string;
  handoffTokenExpiresAt?: Date;
  handoffTokenRegenerationCount?: number;
  handoffTokenLastRegenerationReason?: string;
} | null> {
  return Delivery.findById(deliveryId)
    .select(
      '+handoffTokenHash +handoffTokenExpiresAt +handoffTokenUsedAt ' +
        '+handoffTokenRegenerationCount +handoffTokenLastRegenerationReason',
    )
    .lean();
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterEach(async () => {
  await Delivery.deleteMany({});
  await AuditLog.deleteMany({});
  if (originalTtl === undefined) delete process.env.QR_TOKEN_TTL_SECONDS;
  else process.env.QR_TOKEN_TTL_SECONDS = originalTtl;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

describe('QR_TOKEN_TTL_SECONDS config borders', () => {
  it('defaults to 1800 when unset or blank', () => {
    delete process.env.QR_TOKEN_TTL_SECONDS;
    expect(getQrTokenTtlSeconds()).toBe(1800);
    process.env.QR_TOKEN_TTL_SECONDS = '  ';
    expect(getQrTokenTtlSeconds()).toBe(1800);
  });

  it('accepts the inclusive borders 1 and 86400', () => {
    process.env.QR_TOKEN_TTL_SECONDS = '1';
    expect(getQrTokenTtlSeconds()).toBe(1);
    process.env.QR_TOKEN_TTL_SECONDS = '86400';
    expect(getQrTokenTtlSeconds()).toBe(86400);
  });

  it.each(['0', '86401', '-5', '1.5', 'abc', '0x10', '60s'])('rejects invalid TTL %s', (value) => {
    process.env.QR_TOKEN_TTL_SECONDS = value;
    expect(() => getQrTokenTtlSeconds()).toThrow(/QR_TOKEN_TTL_SECONDS/);
    expect(() => generateQrToken('delivery-1')).toThrow(/QR_TOKEN_TTL_SECONDS/);
  });

  it('embeds exactly the configured TTL in the issued token', () => {
    process.env.QR_TOKEN_TTL_SECONDS = '60';
    const issued = issueQrToken(
      'delivery-1',
      1_700_000_000_000,
      '00000000-0000-4000-8000-000000000001',
    );
    expect(issued.ttlSeconds).toBe(60);
    expect(issued.expiresAt.getTime() - issued.issuedAt.getTime()).toBe(60_000);
    expect(verifyQrToken(issued.token, issued.issuedAt.getTime()).expiresAt).toBe(
      issued.expiresAt.getTime(),
    );
  });
});

describe('verification expiry borders', () => {
  it('verifies strictly before expiry and rejects at and after expiry', () => {
    process.env.QR_TOKEN_TTL_SECONDS = '60';
    const issued = issueQrToken(
      'delivery-1',
      1_700_000_000_000,
      '00000000-0000-4000-8000-000000000002',
    );
    const expiresAt = issued.expiresAt.getTime();

    expect(verifyQrToken(issued.token, expiresAt - 1).deliveryId).toBe('delivery-1');
    expect(() => verifyQrToken(issued.token, expiresAt)).toThrow(/expired/);
    expect(() => verifyQrToken(issued.token, expiresAt + 1)).toThrow(/expired/);
  });

  it('rejects a forged token even when it claims a future expiry', () => {
    const token = generateQrToken('delivery-1');
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
    decoded.expiresAt += 3_600_000;
    const forged = Buffer.from(JSON.stringify(decoded)).toString('base64url');
    expect(() => verifyQrToken(forged)).toThrow(/signature/);
  });
});

describe('safe regeneration', () => {
  it('issues, then regenerates atomically invalidating the prior token with audit', async () => {
    const deliveryId = await createDelivery();
    const actorId = String(new mongoose.Types.ObjectId());

    const first = await deliveryQrService.generateHandoffQrCode(deliveryId, { actorId });
    expect(first.regenerated).toBe(false);
    expect(first.reason).toBe('initial_issue');
    expect((await storedTokenState(deliveryId))?.handoffTokenHash).toBe(hashQrToken(first.token));
    // Stored expiry is the exact expiry embedded in the signed token.
    expect((await storedTokenState(deliveryId))?.handoffTokenExpiresAt?.getTime()).toBe(
      first.expiresAt.getTime(),
    );

    const second = await deliveryQrService.generateHandoffQrCode(deliveryId, {
      actorId,
      reason: 'lost_or_unreadable',
    });
    expect(second.regenerated).toBe(true);
    expect(second.token).not.toBe(first.token);

    const state = await storedTokenState(deliveryId);
    expect(state?.handoffTokenHash).toBe(hashQrToken(second.token));
    expect(state?.handoffTokenHash).not.toBe(hashQrToken(first.token));
    expect(state?.handoffTokenRegenerationCount).toBe(1);
    expect(state?.handoffTokenLastRegenerationReason).toBe('lost_or_unreadable');
    // The superseded token no longer matches any delivery: verification,
    // which claims by current hash, cannot accept it.
    expect(await Delivery.findOne({ handoffTokenHash: hashQrToken(first.token) })).toBeNull();

    const audits = await AuditLog.find({ targetId: deliveryId }).sort({ createdAt: 1 }).lean();
    expect(audits.map((a) => a.action)).toEqual(['handoff.qr_issued', 'handoff.qr_regenerated']);
    expect(String(audits[1].actor)).toBe(actorId);
    expect(audits[1].meta).toMatchObject({
      reason: 'lost_or_unreadable',
      regenerated: true,
      previousTokenHash: hashQrToken(first.token),
      newTokenHash: hashQrToken(second.token),
      ttlSeconds: second.ttlSeconds,
    });
  });

  it('defaults the reason to expired_token when renewing an expired token', async () => {
    const deliveryId = await createDelivery();
    await deliveryQrService.generateHandoffQrCode(deliveryId);
    await Delivery.updateOne(
      { _id: deliveryId },
      { handoffTokenExpiresAt: new Date(Date.now() - 1000) },
    );

    const renewed = await deliveryQrService.generateHandoffQrCode(deliveryId);
    expect(renewed.regenerated).toBe(true);
    expect(renewed.reason).toBe('expired_token');
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('rejects regeneration after verification and leaves the token untouched', async () => {
    const deliveryId = await createDelivery();
    const first = await deliveryQrService.generateHandoffQrCode(deliveryId);
    await Delivery.updateOne({ _id: deliveryId }, { handoffTokenUsedAt: new Date() });

    await expect(deliveryQrService.generateHandoffQrCode(deliveryId)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect((await storedTokenState(deliveryId))?.handoffTokenHash).toBe(hashQrToken(first.token));
    expect(await AuditLog.countDocuments({ action: 'handoff.qr_regenerated' })).toBe(0);
  });

  it('rejects an unknown regeneration reason without invalidating the token', async () => {
    const deliveryId = await createDelivery();
    const first = await deliveryQrService.generateHandoffQrCode(deliveryId);

    await expect(
      deliveryQrService.generateHandoffQrCode(deliveryId, { reason: 'just because' }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect((await storedTokenState(deliveryId))?.handoffTokenHash).toBe(hashQrToken(first.token));
  });

  it('rejects regeneration for a delivery not in progress', async () => {
    counter += 1;
    const delivery = await Delivery.create({
      status: DeliveryStatus.PENDING,
      trackingNumber: `QR380-PENDING-${counter}-${Date.now()}`,
    });
    await expect(
      deliveryQrService.generateHandoffQrCode(String(delivery._id)),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('allows only one of two concurrent regenerations to win', async () => {
    const deliveryId = await createDelivery();
    await deliveryQrService.generateHandoffQrCode(deliveryId);

    const results = await Promise.allSettled([
      deliveryQrService.generateHandoffQrCode(deliveryId, { reason: 'renewal_requested' }),
      deliveryQrService.generateHandoffQrCode(deliveryId, { reason: 'security_concern' }),
    ]);

    const fulfilled = results.filter(
      (
        r,
      ): r is PromiseFulfilledResult<
        Awaited<ReturnType<typeof deliveryQrService.generateHandoffQrCode>>
      > => r.status === 'fulfilled',
    );
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 });

    // The stored token is exactly the winner's, and only one regeneration
    // was audit-logged.
    expect((await storedTokenState(deliveryId))?.handoffTokenHash).toBe(
      hashQrToken(fulfilled[0].value.token),
    );
    expect((await storedTokenState(deliveryId))?.handoffTokenRegenerationCount).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'handoff.qr_regenerated' })).toBe(1);
  });

  it('allows sequential regenerations, each invalidating the previous token', async () => {
    const deliveryId = await createDelivery();
    const first = await deliveryQrService.generateHandoffQrCode(deliveryId);
    const second = await deliveryQrService.generateHandoffQrCode(deliveryId);
    const third = await deliveryQrService.generateHandoffQrCode(deliveryId);

    const state = await storedTokenState(deliveryId);
    expect(state?.handoffTokenHash).toBe(hashQrToken(third.token));
    expect(state?.handoffTokenRegenerationCount).toBe(2);
    expect(
      await Delivery.findOne({
        handoffTokenHash: { $in: [hashQrToken(first.token), hashQrToken(second.token)] },
      }),
    ).toBeNull();
  });
});
