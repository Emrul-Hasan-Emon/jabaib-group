import { BadRequestException } from '@nestjs/common';

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parse the `startDate`/`endDate` (alias `from`/`to`) list filters.
 *
 * A bare `YYYY-MM-DD` end date means "through the end of that day" — otherwise
 * `endDate=<today>` would stop at midnight and hide everything placed today.
 * Unparseable values are a 400 instead of reaching Postgres as `Invalid Date`.
 */
export function parseDateRange(query: Record<string, string>): {
  start?: Date;
  end?: Date;
} {
  const rawStart = query.startDate ?? query.from;
  const rawEnd = query.endDate ?? query.to;
  return {
    start: rawStart ? toDate(rawStart, 'startDate') : undefined,
    end: rawEnd ? toDate(rawEnd, 'endDate', true) : undefined,
  };
}

function toDate(raw: string, field: string, endOfDay = false): Date {
  const value = String(raw).trim();
  const date = new Date(
    endOfDay && BARE_DATE.test(value) ? `${value}T23:59:59.999Z` : value,
  );
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${field} must be a valid date`);
  }
  return date;
}
