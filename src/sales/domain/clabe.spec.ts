import { bankNameOfClabe, isValidClabe } from './clabe';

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

describe('bankNameOfClabe (bot-sale-cancel / T3)', () => {
  it('names the bank of the first three digits; unknown codes are null', () => {
    expect(bankNameOfClabe('012180001234567899')).toBe('BBVA MEXICO');
    expect(bankNameOfClabe('002180700123456788')).toBe('BANAMEX');
    expect(bankNameOfClabe('072180000000000000')).toBe('BANORTE');
    expect(bankNameOfClabe('999180001234567899')).toBeNull();
  });

  it('the documented examples (doc 74 §5.5, §8.3; bot contract §4.3) are valid CLABEs', () => {
    expect(isValidClabe('012180001234567899')).toBe(true);
    expect(isValidClabe('002180700123456788')).toBe(true);
  });
});
