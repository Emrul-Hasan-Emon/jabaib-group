import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  IsBdPhone,
  bdPhoneVariants,
  isBdPhone,
  normalizeBdPhone,
  phoneSearchTerm,
} from './is-bd-phone';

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

  it('normalises a valid number to 01XXXXXXXXX and leaves others alone', () => {
    expect(normalizeBdPhone('+880 1711-000001')).toBe('01711000001');
    expect(normalizeBdPhone('8801711000001')).toBe('01711000001');
    expect(normalizeBdPhone('01711000001')).toBe('01711000001');
    expect(normalizeBdPhone('12345')).toBe('12345');
    expect(normalizeBdPhone('')).toBe('');
  });

  it('lists the spellings an old row may use', () => {
    expect(bdPhoneVariants('+880 1711-000001')).toEqual([
      '+880 1711-000001',
      '01711000001',
      '8801711000001',
      '+8801711000001',
    ]);
    expect(bdPhoneVariants('nope')).toEqual([]);
  });

  it('stores the normalised number through the decorator', () => {
    class Dto {
      @IsBdPhone()
      phone?: string;
    }
    const dto = plainToInstance(Dto, { phone: '+8801711000001' });
    expect(dto.phone).toBe('01711000001');
    expect(validateSync(dto)).toHaveLength(0);
    expect(plainToInstance(Dto, { phone: '12345' }).phone).toBe('12345');
  });

  it('searches a number by the digits every spelling shares', () => {
    expect(phoneSearchTerm('+880 1711-000001')).toBe('1711000001');
    expect(phoneSearchTerm('01711000001')).toBe('1711000001');
    expect(phoneSearchTerm('0171')).toBe('0171'); // partial: as typed
    expect(phoneSearchTerm(' Rafi ')).toBe('Rafi');
  });
});
