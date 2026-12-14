import {
  fullName,
  hasMatchKeys,
  matchedByOf,
  matchKeysOf,
  pairMatchedBy,
} from './customer-match';

describe('customer match rules (doc 76 §5.1)', () => {
  it('52 and 521 forms of one Mexican mobile are the same phone', () => {
    const keys = matchKeysOf({ phoneCountryCode: '52', phone: '5512345678' });
    expect(keys.phonePairs).toEqual(
      expect.arrayContaining([
        { phoneCountryCode: '52', phone: '5512345678' },
        { phoneCountryCode: '521', phone: '5512345678' },
        { phoneCountryCode: '52', phone: '15512345678' },
      ]),
    );
    expect(
      matchedByOf(keys, { phoneCountryCode: '521', phone: '5512345678' }),
    ).toEqual(['PHONE']);
    expect(
      matchedByOf(keys, { phoneCountryCode: '52', phone: '5512345679' }),
    ).toEqual([]);
  });

  it('a phone without a country code is not matched; a junk phone neither', () => {
    expect(matchKeysOf({ phone: '5512345678' }).phonePairs).toEqual([]);
    expect(
      matchKeysOf({ phoneCountryCode: '52', phone: 'abc' }).phonePairs,
    ).toEqual([]);
  });

  it('email: trimmed and lower case, exact (wildcards are plain characters)', () => {
    const keys = matchKeysOf({ email: '  Roberto@Mail.MX ' });
    expect(keys.email).toBe('roberto@mail.mx');
    expect(matchedByOf(keys, { email: 'ROBERTO@mail.mx' })).toEqual(['EMAIL']);
    expect(
      matchedByOf(matchKeysOf({ email: 'r_b%@x.mx' }), { email: 'rab@x.mx' }),
    ).toEqual([]);
    expect(matchKeysOf({ email: '   ' }).email).toBeNull();
  });

  it('hasMatchKeys / pairMatchedBy / fullName', () => {
    expect(hasMatchKeys(matchKeysOf({}))).toBe(false);
    expect(
      pairMatchedBy(
        { phoneCountryCode: '52', phone: '5512345678', email: 'a@b.mx' },
        { phoneCountryCode: '521', phone: '5512345678', email: 'A@B.MX' },
      ),
    ).toEqual(['PHONE', 'EMAIL']);
    expect(fullName({ firstName: 'Ana', lastName: null })).toBe('Ana');
    expect(fullName({ firstName: 'Ana', lastName: 'Ruiz' })).toBe('Ana Ruiz');
  });
});
