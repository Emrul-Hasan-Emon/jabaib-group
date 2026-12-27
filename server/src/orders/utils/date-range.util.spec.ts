import { BadRequestException } from '@nestjs/common';
import { parseDateRange } from './date-range.util';
import { dhakaDate } from '../../common/dhaka-time';

describe('parseDateRange (Dhaka calendar days)', () => {
  it('reads a bare date as a whole day in Dhaka', () => {
    const { start, end } = parseDateRange({
      startDate: '2026-12-28',
      endDate: '2026-12-28',
    });
    expect(start?.toISOString()).toBe('2026-12-27T18:00:00.000Z');
    expect(end?.toISOString()).toBe('2026-12-28T17:59:59.999Z');
  });

  it('keeps a full timestamp as given, and accepts from/to', () => {
    const { start, end } = parseDateRange({
      from: '2026-12-28T10:00:00Z',
      to: '2026-12-29T10:00:00Z',
    });
    expect(start?.toISOString()).toBe('2026-12-28T10:00:00.000Z');
    expect(end?.toISOString()).toBe('2026-12-29T10:00:00.000Z');
  });

  it('rejects an unparseable date with a 400', () => {
    expect(() => parseDateRange({ startDate: 'nope' })).toThrow(
      BadRequestException,
    );
  });
});

describe('dhakaDate', () => {
  it('rolls over at midnight Dhaka time, not UTC', () => {
    expect(dhakaDate(new Date('2026-12-27T17:59:59Z'))).toBe('2026-12-27');
    expect(dhakaDate(new Date('2026-12-27T18:00:00Z'))).toBe('2026-12-28');
  });
});
