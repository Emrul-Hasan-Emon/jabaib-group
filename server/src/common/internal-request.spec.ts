import type { Request } from 'express';
import { isInternalRequest } from './internal-request';

function req(remoteAddress: string, xff?: string): Request {
  return {
    headers: xff ? { 'x-forwarded-for': xff } : {},
    socket: { remoteAddress },
  } as unknown as Request;
}

describe('isInternalRequest', () => {
  it('treats a direct loopback call (website server → API port) as internal', () => {
    expect(isInternalRequest(req('127.0.0.1'))).toBe(true);
    expect(isInternalRequest(req('::1'))).toBe(true);
    expect(isInternalRequest(req('::ffff:127.0.0.1'))).toBe(true);
  });

  it('never treats traffic forwarded by Nginx as internal', () => {
    expect(isInternalRequest(req('127.0.0.1', '203.0.113.7'))).toBe(false);
    // A client trying to pose as localhost still arrives via Nginx with XFF.
    expect(isInternalRequest(req('127.0.0.1', '127.0.0.1, 203.0.113.7'))).toBe(
      false,
    );
  });

  it('never treats a non-loopback socket as internal', () => {
    expect(isInternalRequest(req('203.0.113.7'))).toBe(false);
  });
});
