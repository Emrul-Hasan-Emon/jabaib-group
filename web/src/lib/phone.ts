/**
 * Same rule as the API's IsBdPhone: 01[3-9] and 8 more digits, optionally
 * prefixed with 88 / +88; spaces and dashes are ignored.
 */
export function isBdPhone(value: string): boolean {
  return /^(?:\+?88)?01[3-9]\d{8}$/.test(value.replace(/[\s-]/g, ""));
}
