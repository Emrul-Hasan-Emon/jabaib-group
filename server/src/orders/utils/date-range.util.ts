import { BadRequestException } from '@nestjs/common';
import { DHAKA_UTC_OFFSET } from '../../common/dhaka-time';

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parse the `startDate`/`endDate` (alias `from`/`to`) list filters.
 *
 * A bare `YYYY-MM-DD` is a Bangladesh calendar day (the admin's date picker):
 * a start date begins at 00:00 Dhaka time and an end date runs through 23:59
 * Dhaka time. Read as UTC, a day would run 06:00–06:00 and orders placed
 * after midnight in Dhaka would land on the previous day.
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
    BARE_DATE.test(value)
      ? `${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}${DHAKA_UTC_OFFSET}`
      : value,
  );
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${field} must be a valid date`);
  }
  return date;
}
