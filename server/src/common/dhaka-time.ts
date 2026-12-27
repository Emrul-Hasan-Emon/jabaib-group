/**
 * The shop works on Bangladesh time (UTC+6, no daylight saving), whatever
 * time zone the server runs in. A "day" in an admin date filter or an order
 * number is a Dhaka calendar day.
 */
export const DHAKA_UTC_OFFSET = '+06:00';
const OFFSET_MS = 6 * 60 * 60 * 1000;

/** YYYY-MM-DD of the given instant in Dhaka. */
export function dhakaDate(at: Date = new Date()): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}
