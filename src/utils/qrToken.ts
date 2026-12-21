import crypto from 'crypto';

/**
 * Handoff QR token primitives (issue #380).
 *
 * Expiry policy: a token is valid strictly before its `expiresAt` instant
 * (`now < expiresAt`) and expired at or after it. The TTL comes from the
 * validated `QR_TOKEN_TTL_SECONDS` config (see `src/config/env.ts`, which
 * enforces the same bounds at boot); it is re-validated here so a runtime
 * override can never mint a token outside the policy bounds.
 */

export const QR_TOKEN_TTL_DEFAULT_SECONDS = 1800;
export const QR_TOKEN_TTL_MIN_SECONDS = 1;
export const QR_TOKEN_TTL_MAX_SECONDS = 86400;

export interface HandoffQrToken {
  deliveryId: string;
  expiresAt: number;
  nonce: string;
  signature: string;
}

export interface IssuedQrToken {
  token: string;
  issuedAt: Date;
  expiresAt: Date;
  ttlSeconds: number;
}

export function getQrTokenTtlSeconds(): number {
  const raw = process.env.QR_TOKEN_TTL_SECONDS?.trim();
  if (!raw) return QR_TOKEN_TTL_DEFAULT_SECONDS;
  // Decimal digits only: rejects "1.5", "-5", "0x10" and other spellings
  // Number() would otherwise coerce into range.
  const ttl = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(ttl) || ttl < QR_TOKEN_TTL_MIN_SECONDS || ttl > QR_TOKEN_TTL_MAX_SECONDS) {
    throw new Error(
      `QR_TOKEN_TTL_SECONDS must be an integer between ${QR_TOKEN_TTL_MIN_SECONDS} and ${QR_TOKEN_TTL_MAX_SECONDS}`,
    );
  }
  return ttl;
}

export function getQrTokenSecret(): string {
  const secret = process.env.QR_TOKEN_SECRET ?? process.env.JWT_SECRET ?? '';
  if (secret.length < 16) throw new Error('QR_TOKEN_SECRET must contain at least 16 characters');
  return secret;
}

/** Mint a token and report the exact expiry embedded in it. */
export function issueQrToken(
  deliveryId: string,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): IssuedQrToken {
  const ttlSeconds = getQrTokenTtlSeconds();
  const expiresAtMs = now + ttlSeconds * 1000;
  const payload = `${deliveryId}:${expiresAtMs}:${nonce}`;
  const signature = crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
  const token = Buffer.from(
    JSON.stringify({ deliveryId, expiresAt: expiresAtMs, nonce, signature }),
  ).toString('base64url');
  return {
    token,
    issuedAt: new Date(now),
    expiresAt: new Date(expiresAtMs),
    ttlSeconds,
  };
}

export function generateQrToken(
  deliveryId: string,
  now = Date.now(),
  nonce = crypto.randomUUID(),
): string {
  return issueQrToken(deliveryId, now, nonce).token;
}

export function hashQrToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function verifyQrToken(
  token: string,
  now = Date.now(),
): { deliveryId: string; expiresAt: number } {
  let decoded: HandoffQrToken;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8')) as HandoffQrToken;
  } catch {
    throw new Error('Invalid QR token format');
  }

  if (
    !decoded ||
    typeof decoded.deliveryId !== 'string' ||
    !decoded.deliveryId ||
    typeof decoded.expiresAt !== 'number' ||
    !Number.isFinite(decoded.expiresAt) ||
    decoded.expiresAt <= 0 ||
    typeof decoded.nonce !== 'string' ||
    !decoded.nonce ||
    typeof decoded.signature !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(decoded.signature)
  ) {
    throw new Error('Invalid QR token format');
  }

  // Signature first: a forged token learns nothing about expiry.
  const payload = `${decoded.deliveryId}:${decoded.expiresAt}:${decoded.nonce}`;
  const expected = crypto.createHmac('sha256', getQrTokenSecret()).update(payload).digest('hex');
  const actualBuffer = Buffer.from(decoded.signature, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    throw new Error('Invalid QR token signature');
  }

  if (now >= decoded.expiresAt) throw new Error('QR token has expired');

  return { deliveryId: decoded.deliveryId, expiresAt: decoded.expiresAt };
}
