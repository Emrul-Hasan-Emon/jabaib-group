import { validateSync } from 'class-validator';
import { IsBdPhone, isBdPhone } from './is-bd-phone';

describe('isBdPhone', () => {
  it.each([
    '01712345678',
    '01312345678',
    '01912345678',
    '+8801712345678',
    '8801712345678',
    '01712-345678',
    '017 1234 5678',
  ])('accepts %s', (v) => expect(isBdPhone(v)).toBe(true));

  it.each([
    '12345',
    '01212345678', // no 012 operator
    '0171234567', // 10 digits
    '017123456789', // 12 digits
    '+8801712345678x',
    'abc',
    '',
    1712345678,
    null,
  ])('rejects %p', (v) => expect(isBdPhone(v)).toBe(false));

  it('lets an empty value through the decorator (IsNotEmpty decides)', () => {
    class Dto {
      @IsBdPhone()
      phone?: string;
    }
    const make = (phone: string) => Object.assign(new Dto(), { phone });
    expect(validateSync(make(''))).toHaveLength(0);
    expect(validateSync(make('01712345678'))).toHaveLength(0);
    expect(validateSync(make('12345'))[0].constraints).toEqual({
      isBdPhone: 'Enter a valid Bangladeshi mobile number, e.g. 01712345678',
    });
  });
});
