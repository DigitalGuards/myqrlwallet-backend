/**
 * Crypto primitive boundary.
 *
 * This is the only file in the backend allowed to import node:crypto (or any
 * crypto library); the fence is enforced by ESLint no-restricted-imports.
 *
 * The backend deliberately does almost no cryptography: the dApp Connect
 * relay routes E2E-encrypted ciphertext (ML-KEM-768 + AES-256-GCM, performed
 * by the SDK and the wallet) and never sees plaintext or key material. The
 * primitives needed server-side are a timing-safe comparison for the
 * /metrics and /relay/stats bearer token and the random relay delivery epoch.
 * Any future primitive must be added
 * here, not inlined at a call site.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time string comparison for secret tokens. Length mismatches
 * return false without a byte comparison; the early exit leaks only the
 * length, which for our random fixed-length ops tokens is not secret.
 */
export function timingSafeEqualStrings(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Fresh relay delivery epoch: 128 random bits as 32 lowercase hex characters.
 * The epoch is an opaque label for one channel record. It is not a secret and
 * keys nothing; it only lets a receiver tell one relay lifetime from another.
 */
export function randomEpoch(): string {
  return randomBytes(16).toString('hex');
}
