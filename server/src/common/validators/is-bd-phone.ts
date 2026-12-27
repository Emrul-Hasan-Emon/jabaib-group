import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

/**
 * A Bangladeshi mobile number: 01[3-9] and 8 more digits, optionally
 * prefixed with 88 / +88. Spaces and dashes are allowed (they are how people
 * write numbers) and ignored. Only the format is checked: the value is stored
 * as sent, so numbers already saved keep matching for phone sign-in.
 */
export const BD_PHONE_PATTERN = /^(?:\+?88)?01[3-9]\d{8}$/;

export function isBdPhone(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    BD_PHONE_PATTERN.test(value.replace(/[\s-]/g, ''))
  );
}

export function IsBdPhone(options?: ValidationOptions): PropertyDecorator {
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
