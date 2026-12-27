import cors from 'cors';
import type { NextFunction, Request, Response } from 'express';
import { CONFIG } from '../config/index.js';
import { HttpError } from '../utils/guards.js';

// Browser-extension origins are allowed as a SCHEME rather than per-ID:
// unpacked extension IDs differ per machine, and a request WITHOUT an
// Origin header (curl, native clients) already passes below, so an
// extension page gains no capability a headerless client does not have.
// Web pages remain gated by the ALLOWED_ORIGINS allowlist.
const EXTENSION_SCHEMES = ['chrome-extension://', 'moz-extension://', 'safari-web-extension://'];

// MyQRLWallet Desktop 1.4.6 and later serves its wallet window from this
// origin. A web page cannot claim it, and a native client can already omit
// Origin, so allowing it grants nothing a headerless client lacks.
const DESKTOP_ORIGINS = ['app://wallet'];

/** True when a request from this Origin may use the API (or carries no Origin). */
export function isAllowedOrigin(origin: string | undefined): boolean {
  return (
    !origin ||
    CONFIG.ALLOWED_ORIGINS.includes(origin) ||
    DESKTOP_ORIGINS.includes(origin.toLowerCase()) ||
    // Schemes are case-insensitive (RFC 6454); browsers normalize the
    // Origin header to lowercase, but custom clients may not.
    EXTENSION_SCHEMES.some((scheme) => origin.toLowerCase().startsWith(scheme))
  );
}

/**
 * Response headers a page may need to read: the server's clock, so that a page
 * can tell how old a block is on a device whose own clock is wrong, and what
 * the rate limiters send.
 */
const EXPOSED_HEADERS = [
  'Date',
  'Retry-After',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  'RateLimit-Policy',
  'RateLimit',
];

/**
 * Runs before any middleware that can answer early (rate limiters, body
 * parsers) so their 4xx answers stay readable by a page on an allowed
 * origin. It only sets headers: it never rejects and never ends the
 * response, and a request without an Origin or from a disallowed one is
 * left untouched (corsMiddleware still refuses the latter later).
 */
export const exposeCorsOnEarlyAnswers = (req: Request, res: Response, next: NextFunction): void => {
  // Every answer on the route depends on the Origin header, so a cache must
  // key on it whether or not this request is allowed.
  res.vary('Origin');
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS.join(', '));
  }
  next();
};

export const corsMiddleware = cors({
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      // 403, not a generic 500: a disallowed Origin is a client-side policy
      // rejection, not a server fault.
      callback(new HttpError(403, 'Not allowed by CORS'));
    }
  },
  // Let browsers cache the preflight for 10 minutes.
  maxAge: 600,
});
