import { isValidClabe } from './clabe';

describe('isValidClabe (bot-sale-cancel / T1)', () => {
  it('accepts a CLABE whose 18th digit is the 3-7-1 check digit', () => {
    expect(isValidClabe('002010077777777771')).toBe(true);
    expect(isValidClabe('032180000118359719')).toBe(true);
  });

  it('rejects a wrong check digit, a wrong length or non-digits', () => {
    expect(isValidClabe('002010077777777772')).toBe(false);
    expect(isValidClabe('00201007777777777')).toBe(false);
    expect(isValidClabe('0020100777777777711')).toBe(false);
    expect(isValidClabe('00201007777777777a')).toBe(false);
  });
});
