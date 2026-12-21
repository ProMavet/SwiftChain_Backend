import mongoose, { Schema, Document } from 'mongoose';
import type { Asset } from '../types/asset';

export interface IDelivery extends Document {
  deliveryId: string;
  driverId: string;
  userId: string;
  sender: mongoose.Types.ObjectId;
  recipient: mongoose.Types.ObjectId;
  contractId?: string;
  metadata?: Record<string, unknown>;
  trackingNumber?: string;
  customer?: ICustomer;
  pickup?: ILocation;
  dropoff?: ILocation;
  package?: IPackage;
  deliveryFee?: number;
  deliveryFeeAsset?: Asset;
  escrowAmount?: number;
  escrowAsset?: Asset;
  /**
   * Funding deadline: set at creation when an escrow amount is configured.
   * If the escrow is not funded by this instant the delivery is cancelled by
   * the funding-window lapse scan (see escrowService.scanLapsedFundingWindows).
   */
  fundBy?: Date;
  /** Why the delivery was cancelled (e.g. a lapsed escrow funding window). */
  cancellationReason?: string;
  notes?: string;
  pickupCoordinates: {
    lat: number;
    lng: number;
    address: string;
  };
  dropoffCoordinates: {
    lat: number;
    lng: number;
    address: string;
  };
  status: DeliveryStatus;
  distance?: number;
  estimatedDuration?: number;
  actualDuration?: number;
  proofOfDelivery?: IProofOfDelivery;
  /**
   * Verified on-chain handoff proof that gated completion (issue #381),
   * stamped by the completion transition. Absent until then; live
   * verification status is resolved by `completionProofService`.
   */
  onChainHandoffProof?: IOnChainHandoffProof;
  /**
   * Explicit admin/enterprise override that gated completion without an
   * on-chain proof (issue #381). Always paired with an audit-log entry.
   */
  completionOverride?: ICompletionOverride;
  proofShareCount?: number;
  handoffTokenHash?: string;
  handoffTokenExpiresAt?: Date;
  handoffTokenRegeneratedAt?: Date;
  /** How many times a prior handoff token was invalidated by regeneration (#380). */
  handoffTokenRegenerationCount?: number;
  /** Reason recorded for the most recent handoff QR (re)issuance (#380). */
  handoffTokenLastRegenerationReason?: string;
  handoffTokenUsedAt?: Date;
  isDeleted?: boolean;
  deletedAt?: Date | null;
  deletedBy?: string;
  createdAt: Date;
  updatedAt: Date;
  softDelete(userId?: string): Promise<this>;
  restore(): Promise<this>;
}

export enum DeliveryStatus {
  PENDING = 'pending',
  FUNDED = 'funded',
  ASSIGNED = 'assigned',
  IN_PROGRESS = 'in_progress',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
}

export interface ICustomer {
  name: string;
  phone: string;
  email?: string;
}

export interface ILocation {
  address: string;
  city?: string;
  state?: string;
  zipCode?: string;
  instructions?: string;
}

export interface IPackage {
  description: string;
  weight: number;
  size?: string;
  isFragile?: boolean;
  requiresSignature?: boolean;
}

/**
 * Canonical proof-of-delivery payload (`swiftchain.pod.v1`).
 *
 * The field set and order are part of the signed schema: changing either
 * requires a new schema version, because verifiers re-canonicalise this
 * object and compare it byte-for-byte with the persisted canonical string.
 * `latitude`/`longitude` are both `null` when the upload carried no fix.
 */
export interface IProofOfDeliveryPayload {
  schema: 'swiftchain.pod.v1';
  /** Delivery reference (the delivery document id). */
  deliveryId: string;
  /** User id (string) of the driver who handed over the parcel. */
  driverId: string;
  /** SHA-256 hex digest of the proof photo bytes. */
  photoHash: string;
  /** Storage key the proof photo can be retrieved by. */
  photoRef: string;
  latitude: number | null;
  longitude: number | null;
  /** ISO-8601 instant the proof was captured/signed. */
  timestamp: string;
}

/** A canonical PoD payload plus the attestation signature over it. */
export interface ISignedProofOfDeliveryPayload {
  payload: IProofOfDeliveryPayload;
  /** Deterministic serialisation of `payload`; the exact bytes signed. */
  canonicalPayload: string;
  /** Base64 Ed25519 signature, or hex HMAC-SHA256, per `algorithm`. */
  signature: string;
  /**
   * Absent on records signed before the algorithm was persisted — those
   * are HMAC-SHA256.
   */
  algorithm?: 'ed25519' | 'hmac-sha256';
  /** Stellar public key (`G...`) of the attestation key; Ed25519 only. */
  publicKey?: string;
  signedAt: Date;
}

/** Image evidence a driver uploads to prove a delivery was completed. */
export interface IProofOfDelivery {
  /** Backend-specific object key (S3 key or local relative path). */
  storageKey: string;
  /** URL the image can be retrieved from. */
  imageUrl: string;
  storageDriver: string;
  mimeType: string;
  sizeBytes: number;
  /** User id (string) of the driver who uploaded the proof. */
  uploadedBy: string;
  uploadedAt: Date;
  contentHash: string;
  signedPayload?: ISignedProofOfDeliveryPayload;
}

/** On-chain coordinates of a verified handoff/attestation event (#381). */
export interface IOnChainHandoffProof {
  transactionHash: string;
  ledgerSequence: number;
  contractId?: string;
  topic?: string;
  eventLogId?: string;
  /** When the indexer finished processing the event. */
  verifiedAt?: Date;
}

/** Admin/enterprise completion override with its mandatory reason (#381). */
export interface ICompletionOverride {
  by: string;
  role: string;
  reason: string;
  at: Date;
}

const DeliverySchema = new Schema<IDelivery>(
  {
    deliveryId: { type: String, unique: true, sparse: true },
    driverId: { type: String },
    userId: { type: String },
    sender: { type: Schema.Types.ObjectId, ref: 'User' },
    recipient: { type: Schema.Types.ObjectId, ref: 'User' },
    contractId: { type: String, trim: true },
    metadata: { type: Schema.Types.Mixed },
    trackingNumber: { type: String, unique: true, sparse: true },
    customer: { type: Schema.Types.Mixed },
    pickup: { type: Schema.Types.Mixed },
    dropoff: { type: Schema.Types.Mixed },
    package: { type: Schema.Types.Mixed },
    deliveryFee: { type: Number },
    deliveryFeeAsset: { type: { code: String, issuer: String }, default: { code: 'XLM' } },
    escrowAmount: { type: Number },
    escrowAsset: { type: { code: String, issuer: String }, default: { code: 'XLM' } },
    fundBy: { type: Date },
    cancellationReason: { type: String },
    notes: { type: String },
    pickupCoordinates: {
      lat: { type: Number },
      lng: { type: Number },
      address: { type: String },
    },
    dropoffCoordinates: {
      lat: { type: Number },
      lng: { type: Number },
      address: { type: String },
    },
    status: {
      type: String,
      enum: Object.values(DeliveryStatus),
      default: DeliveryStatus.PENDING,
    },
    distance: { type: Number },
    estimatedDuration: { type: Number },
    actualDuration: { type: Number },
    proofOfDelivery: { type: Schema.Types.Mixed },
    onChainHandoffProof: { type: Schema.Types.Mixed },
    completionOverride: { type: Schema.Types.Mixed },
    proofShareCount: { type: Number, default: 0, min: 0 },
    handoffTokenHash: { type: String, select: false },
    handoffTokenExpiresAt: { type: Date, select: false },
    handoffTokenRegeneratedAt: { type: Date, select: false },
    handoffTokenRegenerationCount: { type: Number, default: 0, select: false },
    handoffTokenLastRegenerationReason: { type: String, select: false },
    handoffTokenUsedAt: { type: Date, select: false },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: String },
  },
  { timestamps: true, strict: false },
);

// ─── Indexes ────────────────────────────────────────────────────────────────
// trackingNumber/deliveryId already get unique indexes from `unique: true` above.

// GET /api/v1/deliveries: optional status filter, always sorted by createdAt desc
// (src/services/delivery.service.ts#list). A leading createdAt-only match still
// benefits unfiltered listing since it's an index prefix.
DeliverySchema.index({ status: 1, createdAt: -1 });

// GET /api/v1/deliveries?driver=...: optional driver filter, same sort
// (src/services/delivery.service.ts#list).
DeliverySchema.index({ driver: 1, createdAt: -1 });

// GET /api/v1/deliveries/archived: exact match on isDeleted, sorted by deletedAt desc
// (src/services/delivery.service.ts#listArchived).
DeliverySchema.index({ isDeleted: 1, deletedAt: -1 });

// Funding-window lapse scan (src/services/escrow.service.ts#scanLapsedFundingWindows):
// candidates are non-terminal, non-deleted deliveries with a fundBy deadline in
// the past, newest deadline first.
DeliverySchema.index({ fundBy: 1, status: 1, isDeleted: 1 });

DeliverySchema.methods.softDelete = async function (
  this: IDelivery,
  userId?: string,
): Promise<IDelivery> {
  this.isDeleted = true;
  this.deletedAt = new Date();
  if (userId) {
    this.deletedBy = userId;
  }
  return this.save();
};

DeliverySchema.methods.restore = async function (this: IDelivery): Promise<IDelivery> {
  this.isDeleted = false;
  this.deletedAt = null;
  this.deletedBy = undefined;
  return this.save();
};

const Delivery = mongoose.model<IDelivery>('Delivery', DeliverySchema);

export default Delivery;
export { Delivery };
