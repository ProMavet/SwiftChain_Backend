import { Request, Response, NextFunction } from 'express';
import { StatusCodes } from 'http-status-codes';
import { proofOfDeliveryService } from '../services/proofOfDeliveryService';
import type { IUser } from '../interfaces/IUser';
import AppError from '../utils/AppError';
import { sendSuccess } from '../utils/responseWrapper';

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character];
  });

/**
 * POST /api/v1/deliveries/:id/proof-of-delivery
 *
 * Uploads the image a driver captures as evidence of completion. This does
 * not itself mark the delivery completed — it unblocks the completion and
 * escrow-release transitions, which each check for this record separately.
 */
export const uploadProofOfDeliveryHandler = async (
  req: Request<{ id: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const currentUser = (req as Request & { user?: IUser }).user;
    if (!currentUser) {
      throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);
    }

    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file) {
      throw new AppError('A "file" is required.', StatusCodes.BAD_REQUEST);
    }

    const delivery = await proofOfDeliveryService.uploadProofOfDelivery({
      deliveryId: req.params.id,
      uploadedBy: currentUser._id.toString(),
      originalName: file.originalname,
      mimeType: file.mimetype,
      buffer: file.buffer,
      sizeBytes: file.size,
      latitude: req.body?.latitude === undefined ? undefined : Number(req.body.latitude),
      longitude: req.body?.longitude === undefined ? undefined : Number(req.body.longitude),
    });

    sendSuccess(res, { delivery }, 'Proof of delivery uploaded successfully.', StatusCodes.CREATED);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/deliveries/:id/proof-of-delivery
 *
 * Returns the proof-of-delivery record for a delivery, or `null` if none
 * has been uploaded yet.
 */
export const getProofOfDeliveryHandler = async (
  req: Request<{ id: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const proofOfDelivery = await proofOfDeliveryService.getProofOfDelivery(req.params.id);
    sendSuccess(
      res,
      { proofOfDelivery },
      'Proof of delivery retrieved successfully',
      StatusCodes.OK,
    );
  } catch (error) {
    next(error);
  }
};

export const shareProofOfDeliveryHandler = async (
  req: Request<{ id: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const currentUser = (req as Request & { user?: IUser }).user;
    if (!currentUser) throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);

    const share = await proofOfDeliveryService.issueProofShareLink(req.params.id, {
      id: currentUser._id.toString(),
      role: currentUser.role,
    });
    sendSuccess(res, share, 'Proof share link created successfully.', StatusCodes.CREATED);
  } catch (error) {
    next(error);
  }
};

export const getSharedProofOfDeliveryHandler = async (
  req: Request<{ shareId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { deliveryId, expires, signature } = req.query;
    if (
      typeof deliveryId !== 'string' ||
      typeof expires !== 'string' ||
      typeof signature !== 'string'
    ) {
      throw new AppError('Invalid or expired proof share URL.', StatusCodes.NOT_FOUND);
    }

    const proof = await proofOfDeliveryService.getSharedProof({
      shareId: req.params.shareId,
      deliveryId,
      expires,
      signature,
    });
    const metadata = escapeHtml(
      JSON.stringify(
        {
          deliveryId: proof.deliveryId,
          contentHash: proof.contentHash,
          payload: proof.payload,
          signature: proof.signature,
          signedAt: proof.signedAt,
        },
        null,
        2,
      ),
    );
    const imageUrl = escapeHtml(proof.imageUrl);

    res
      .status(StatusCodes.OK)
      .type('html')
      .set('Cache-Control', 'no-store')
      .set('X-Robots-Tag', 'noindex, nofollow')
      .set(
        'Content-Security-Policy',
        "default-src 'none'; img-src https:; style-src 'unsafe-inline'",
      )
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Verified delivery proof</title></head><body><main><h1>Verified delivery proof</h1><p>Signature verified</p><img src="${imageUrl}" alt="Proof of delivery" style="max-width:100%;height:auto"><h2>Signed metadata</h2><pre>${metadata}</pre></main></body></html>`,
      );
  } catch (error) {
    next(error);
  }
};

export const revokeProofShareLinkHandler = async (
  req: Request<{ id: string; shareId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const currentUser = (req as Request & { user?: IUser }).user;
    if (!currentUser) throw new AppError('Authentication required.', StatusCodes.UNAUTHORIZED);

    await proofOfDeliveryService.revokeProofShareLink(req.params.id, req.params.shareId, {
      id: currentUser._id.toString(),
      role: currentUser.role,
    });
    sendSuccess(res, { revoked: true }, 'Proof share link revoked successfully.', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/deliveries/:id/proof-of-delivery/verify
 *
 * Returns the signed proof-of-delivery payload as persisted, with whether
 * it verifies untampered, so third parties can check the handoff proof
 * (and re-verify the Ed25519 signature themselves from the public key).
 */
export const verifyProofOfDeliveryHandler = async (
  req: Request<{ id: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const verification = await proofOfDeliveryService.verifyProofOfDelivery(req.params.id);
    sendSuccess(res, { verification }, 'Proof of delivery verification', StatusCodes.OK);
  } catch (error) {
    next(error);
  }
};
