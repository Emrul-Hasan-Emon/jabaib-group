import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

/**
 * A Bangladeshi mobile number: 01[3-9] and 8 more digits, optionally
 * prefixed with 88 / +88. Spaces and dashes are allowed (they are how people
 * write numbers) and ignored. A valid number is stored as 01XXXXXXXXX, so
 * "+880 1711-000001" and "01711000001" are the same customer; rows saved
 * before this in another spelling are still found via bdPhoneVariants().
 */
export const BD_PHONE_PATTERN = /^(?:\+?88)?01[3-9]\d{8}$/;

export function isBdPhone(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    BD_PHONE_PATTERN.test(value.replace(/[\s-]/g, ''))
  );
}

/** 01XXXXXXXXX for a valid number; anything else is returned unchanged. */
export function normalizeBdPhone<T>(value: T): T | string {
  if (!isBdPhone(value)) return value;
  return (value as string).replace(/[\s-]/g, '').replace(/^\+?88/, '');
}

/**
 * The spellings a number may have been saved under before normalising:
 * the input as typed plus 01…, 8801… and +8801…. Empty for an invalid number.
 */
export function bdPhoneVariants(value: string): string[] {
  if (!isBdPhone(value)) return [];
  const local = normalizeBdPhone(value);
  return [...new Set([value, local, `88${local}`, `+88${local}`])];
}

export function IsBdPhone(options?: ValidationOptions): PropertyDecorator {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) => normalizeBdPhone(value)),
    IsBdPhoneFormat(options),
  );
}

function IsBdPhoneFormat(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isBdPhone',
      validator: {
        // '' means "not given" (the profile form sends it for customers who
        // signed up by email); fields that need a phone add @IsNotEmpty.
        validate: (value) => value === '' || isBdPhone(value),
        defaultMessage: buildMessage(
          () => 'Enter a valid Bangladeshi mobile number, e.g. 01712345678',
          options,
        ),
      },
    },
    options,
  );
}

/**
 * What to put in an ILIKE search: for a valid number, its last ten digits
 * (1711000001), which every spelling of it contains (01…, +8801…, 8801…);
 * anything else is searched as typed.
 */
export function phoneSearchTerm(value: string): string {
  if (!isBdPhone(value)) return value.trim();
  return String(normalizeBdPhone(value)).slice(1);
}
