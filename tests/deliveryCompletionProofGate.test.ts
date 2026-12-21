/**
 * Issue #381 — delivery completion gating on verified on-chain proof.
 *
 * COMPLETED requires a verified on-chain handoff proof (a processed
 * indexer EventLog entry correlated to the delivery with a handoff/
 * attestation topic) or an explicit admin/enterprise override with a
 * reason + audit log. A proof-of-delivery photo alone no longer suffices,
 * and the generic update() path cannot write status at all.
 */

import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Delivery, { DeliveryStatus, IDelivery } from '../src/models/Delivery';
import EventLog from '../src/models/EventLog';
import EventCorrelation from '../src/models/EventCorrelation';
import AuditLog from '../src/models/AuditLog';
import { DeliveryService } from '../src/services/delivery.service';
import { notificationService } from '../src/services/notificationService';

jest.mock('../src/config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('Delivery completion proof gate (#381)', () => {
  let mongod: MongoMemoryServer;
  let service: DeliveryService;
  let notifySpy: jest.SpyInstance;

  const senderId = new Types.ObjectId();
  const adminId = new Types.ObjectId().toHexString();

  const createDelivery = async (status = DeliveryStatus.IN_PROGRESS): Promise<IDelivery> =>
    Delivery.create({
      trackingNumber: `TRK-${new Types.ObjectId().toHexString().slice(-8)}`,
      status,
      sender: senderId,
      contractId: 'CCONTRACT381',
      customer: { name: 'Ada', phone: '+2348000000000' },
      pickup: { address: 'A' },
      dropoff: { address: 'B' },
      package: { description: 'Docs', weight: 1 },
      deliveryFee: 100,
      escrowAmount: 500,
    });

  const addProofOfDeliveryPhoto = async (id: string): Promise<void> => {
    await Delivery.updateOne(
      { _id: id },
      {
        $set: {
          proofOfDelivery: {
            storageKey: `proofs/${id}.jpg`,
            imageUrl: `https://cdn.example.com/proofs/${id}.jpg`,
            storageDriver: 'local',
            mimeType: 'image/jpeg',
            sizeBytes: 1024,
            uploadedBy: senderId.toHexString(),
            uploadedAt: new Date(),
            contentHash: 'abc123',
          },
        },
      },
    );
  };

  /** Seed an indexer correlation + event log for the delivery. */
  const seedOnChainEvent = async (
    delivery: IDelivery,
    options: {
      topic?: string;
      logStatus?: 'pending' | 'processed' | 'failed';
      metadata?: Record<string, unknown>;
    } = {},
  ): Promise<string> => {
    const transactionHash = `tx-${new Types.ObjectId().toHexString()}`;
    const log = await EventLog.create({
      eventType: 'delivery',
      transactionHash,
      ledgerSequence: 4242,
      contractId: 'CCONTRACT381',
      eventData: {},
      status: options.logStatus ?? 'processed',
      processedAt: options.logStatus === 'processed' || !options.logStatus ? new Date() : null,
    });
    await EventCorrelation.create({
      contractId: 'CCONTRACT381',
      transactionHash,
      ledgerSequence: 4242,
      eventType: 'delivery',
      eventLogId: log._id,
      topic: options.topic ?? 'handoff_verified',
      entityType: 'delivery',
      entityId: String(delivery._id),
      metadata: options.metadata ?? null,
    });
    return transactionHash;
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    service = new DeliveryService();
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  }, 30_000);

  beforeEach(() => {
    notifySpy = jest.spyOn(notificationService, 'notifyDeliveryTransition').mockResolvedValue([]);
  });

  afterEach(async () => {
    notifySpy.mockRestore();
    await Promise.all([
      Delivery.deleteMany({}),
      EventLog.deleteMany({}),
      EventCorrelation.deleteMany({}),
      AuditLog.deleteMany({}),
    ]);
  });

  describe('blocked transitions', () => {
    it('blocks completion with only a proof-of-delivery photo (no on-chain proof)', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toThrow(
        /no verified on-chain handoff proof/i,
      );
      expect((await Delivery.findById(id))?.status).toBe(DeliveryStatus.IN_PROGRESS);
    });

    it('blocks completion when the handoff event is not yet processed by the indexer', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);
      await seedOnChainEvent(delivery, { logStatus: 'pending' });

      await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toThrow(
        /on-chain handoff proof/i,
      );
      expect((await Delivery.findById(id))?.status).toBe(DeliveryStatus.IN_PROGRESS);
    });

    it('blocks completion when the processed on-chain event does not attest a handoff', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);
      await seedOnChainEvent(delivery, { topic: 'delivery_created' });

      await expect(service.updateStatus(id, DeliveryStatus.COMPLETED)).rejects.toThrow(
        /on-chain handoff proof/i,
      );
    });

    it('blocks an override attempt by a non-admin role, with no audit entry', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      await expect(
        service.updateStatus(
          id,
          DeliveryStatus.COMPLETED,
          { type: 'user', id: senderId.toHexString(), role: 'driver' },
          { overrideReason: 'Recipient confirmed by phone' },
        ),
      ).rejects.toThrow(/Only an admin or enterprise/i);

      expect((await Delivery.findById(id))?.status).toBe(DeliveryStatus.IN_PROGRESS);
      expect(await AuditLog.countDocuments({ action: 'delivery.completion_override' })).toBe(0);
    });

    it('blocks an admin override without a reason', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      await expect(
        service.updateStatus(id, DeliveryStatus.COMPLETED, {
          type: 'user',
          id: adminId,
          role: 'admin',
        }),
      ).rejects.toThrow(/override/i);
      expect((await Delivery.findById(id))?.status).toBe(DeliveryStatus.IN_PROGRESS);
    });

    it('rejects a too-short override reason', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      await expect(
        service.updateStatus(
          id,
          DeliveryStatus.COMPLETED,
          { type: 'user', id: adminId, role: 'admin' },
          { overrideReason: 'x' },
        ),
      ).rejects.toThrow(/meaningful reason/i);
    });
  });

  describe('allowed transitions', () => {
    it('allows completion with a verified on-chain handoff proof and stamps it', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);
      const txHash = await seedOnChainEvent(delivery);

      const updated = await service.updateStatus(id, DeliveryStatus.COMPLETED);

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
      expect(updated.onChainHandoffProof?.transactionHash).toBe(txHash);
      expect(updated.onChainHandoffProof?.ledgerSequence).toBe(4242);
      expect(updated.completionOverride).toBeUndefined();
    });

    it('allows completion on a processed delivery_status_updated(completed) event', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);
      await seedOnChainEvent(delivery, {
        topic: 'delivery_status_updated',
        metadata: { status: 'completed' },
      });

      const updated = await service.updateStatus(id, DeliveryStatus.COMPLETED);
      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
    });

    it('allows an admin override with reason, stamps it, and audit-logs it', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      const updated = await service.updateStatus(
        id,
        DeliveryStatus.COMPLETED,
        { type: 'user', id: adminId, role: 'admin' },
        { overrideReason: 'Chain indexer outage; recipient confirmed receipt' },
      );

      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
      expect(updated.completionOverride?.by).toBe(adminId);
      expect(updated.completionOverride?.role).toBe('admin');
      expect(updated.completionOverride?.reason).toMatch(/indexer outage/);

      const audit = await AuditLog.findOne({ action: 'delivery.completion_override' });
      expect(audit).not.toBeNull();
      expect(String(audit?.targetId)).toBe(id);
      expect(audit?.meta?.reason).toMatch(/indexer outage/);
    });

    it('allows an enterprise override with reason', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      const updated = await service.updateStatus(
        id,
        DeliveryStatus.COMPLETED,
        { type: 'user', id: adminId, role: 'enterprise' },
        { overrideReason: 'Enterprise client confirmed handoff off-chain' },
      );
      expect(updated.status).toBe(DeliveryStatus.COMPLETED);
      expect(updated.completionOverride?.role).toBe('enterprise');
    });

    it('does not gate non-completion transitions on on-chain proof', async () => {
      const delivery = await createDelivery();
      const updated = await service.updateStatus(String(delivery._id), DeliveryStatus.CANCELLED);
      expect(updated.status).toBe(DeliveryStatus.CANCELLED);
    });
  });

  describe('update() bypass closure', () => {
    it('rejects writing status through the generic update path', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      await expect(
        service.update(id, { status: DeliveryStatus.COMPLETED } as never),
      ).rejects.toThrow(/status cannot be changed through update/i);
      expect((await Delivery.findById(id))?.status).toBe(DeliveryStatus.IN_PROGRESS);
    });

    it('still allows ordinary field updates', async () => {
      const delivery = await createDelivery();
      const updated = await service.update(String(delivery._id), { notes: 'Gate code 1234' });
      expect(updated.notes).toBe('Gate code 1234');
      expect(updated.status).toBe(DeliveryStatus.IN_PROGRESS);
    });
  });

  describe('verification status on delivery detail', () => {
    it('reports unverified with a blocked reason before any proof exists', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);

      const detail = await service.getDetail(id);
      expect(detail.completionVerification.status).toBe('unverified');
      expect(detail.completionVerification.verified).toBe(false);
      expect(detail.completionVerification.canComplete).toBe(false);
      expect(detail.completionVerification.blockedReason).toMatch(/on-chain handoff proof/i);
    });

    it('reports verified once a processed on-chain handoff proof exists', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);
      const txHash = await seedOnChainEvent(delivery);

      const detail = await service.getDetail(id);
      expect(detail.completionVerification.status).toBe('verified');
      expect(detail.completionVerification.canComplete).toBe(true);
      expect(detail.completionVerification.blockedReason).toBeNull();
      expect(detail.completionVerification.proof?.transactionHash).toBe(txHash);
    });

    it('reports override after an override completion', async () => {
      const delivery = await createDelivery();
      const id = String(delivery._id);
      await addProofOfDeliveryPhoto(id);
      await service.updateStatus(
        id,
        DeliveryStatus.COMPLETED,
        { type: 'user', id: adminId, role: 'admin' },
        { overrideReason: 'Recipient confirmed receipt by phone' },
      );

      const detail = await service.getDetail(id);
      expect(detail.completionVerification.status).toBe('override');
      expect(detail.completionVerification.override?.reason).toMatch(/confirmed receipt/);
    });
  });
});
