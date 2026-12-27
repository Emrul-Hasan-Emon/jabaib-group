import type { ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * True for a call made from this same machine straight to the API's port —
 * e.g. the Next.js server rendering a product page via API_INTERNAL_URL
 * (http://127.0.0.1:5000). Public traffic always arrives through Nginx, which
 * adds X-Forwarded-For, so it can never look like this.
 */
export function isInternalRequest(req: Request): boolean {
  return (
    !req.headers['x-forwarded-for'] &&
    LOOPBACK.has(req.socket?.remoteAddress ?? '')
  );
}

/**
 * Rate limiting is per visitor IP. Server-to-server calls from the website
 * would otherwise all share one IP (the server's) and one limit, so they are
 * exempt.
 */
export function skipThrottleForInternal(context: ExecutionContext): boolean {
  return isInternalRequest(context.switchToHttp().getRequest<Request>());
}
