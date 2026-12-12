/**
 * linked-customers / T2 (S3, S8, doc 76 §3.3, §6.1) — the pure comparison of
 * two linked customers: which §6.1 scalar keys differ and the other branch's
 * value of each. Reused by the phase-3 preview.
 */
import {
  LINKED_BILLING_PARTS,
  LINKED_CUSTOMER_FIELDS,
  customerFieldPatch,
  customerSnapshot,
  differingCustomerFields,
  differingCustomerValues,
  type LinkedCustomerRow,
} from './linked-customer-fields';

const base: LinkedCustomerRow = {
  id: 'c-1',
  firstName: 'Roberto',
  lastName: 'Pérez',
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@mail.mx',
  businessName: null,
  rfc: null,
  fiscalRegime: null,
  fiscalZipCode: null,
  billingStreet: null,
  billingExteriorNumber: null,
  billingInteriorNumber: null,
  billingZipCode: null,
  billingNeighborhood: null,
  billingMunicipality: null,
  billingCity: null,
  billingState: null,
  comments: null,
  globalPriceListId: null,
  preferredPaymentMethod: null,
  archivedAt: null,
};

const snap = (over: Partial<LinkedCustomerRow> = {}, tenantId = 't-1') =>
  customerSnapshot(tenantId, { ...base, ...over });

const withPhone = { comparePhone: true };
const noPhone = { comparePhone: false };

describe('LINKED_CUSTOMER_FIELDS (doc 76 §6.1 scalar keys)', () => {
  it('is exactly the §6.1 scalar keys, in contract order, never money', () => {
    expect(LINKED_CUSTOMER_FIELDS).toEqual([
      'firstName',
      'lastName',
      'phone',
      'email',
      'businessName',
      'rfc',
      'fiscalRegime',
      'fiscalZipCode',
      'billingAddress',
      'comments',
      'globalPriceListId',
      'preferredPaymentMethod',
    ]);
    for (const money of [
      'creditEnabled',
      'creditLimitCents',
      'creditDays',
      'creditNote',
      'storeCreditBalanceCents',
      'isTrusted',
    ]) {
      expect(LINKED_CUSTOMER_FIELDS as readonly string[]).not.toContain(money);
    }
  });
});

describe('customerSnapshot', () => {
  it('groups phone and billing address, names the customer and never carries money', () => {
    const s = snap({
      billingStreet: 'Reforma',
      billingCity: 'CDMX',
      archivedAt: new Date('2026-12-01T00:00:00Z'),
    });
    expect(s).toEqual({
      tenantId: 't-1',
      customerId: 'c-1',
      name: 'Roberto Pérez',
      archived: true,
      fields: {
        firstName: 'Roberto',
        lastName: 'Pérez',
        phone: { phoneCountryCode: '52', phone: '5512345678' },
        email: 'roberto@mail.mx',
        businessName: null,
        rfc: null,
        fiscalRegime: null,
        fiscalZipCode: null,
        billingAddress: {
          billingStreet: 'Reforma',
          billingExteriorNumber: null,
          billingInteriorNumber: null,
          billingZipCode: null,
          billingNeighborhood: null,
          billingMunicipality: null,
          billingCity: 'CDMX',
          billingState: null,
        },
        comments: null,
        globalPriceListId: null,
        preferredPaymentMethod: null,
      },
    });
  });

  it('reads a customer without phone or billing data as null blocks, and a name without last name', () => {
    const s = snap({
      lastName: null,
      phone: null,
      phoneCountryCode: null,
    });
    expect(s.name).toBe('Roberto');
    expect(s.archived).toBe(false);
    expect(s.fields.phone).toBeNull();
    expect(s.fields.billingAddress).toBeNull();
  });
});

describe('differingCustomerFields', () => {
  it('is empty for equal customers', () => {
    expect(differingCustomerFields(snap(), snap({}, 't-2'), withPhone)).toEqual(
      [],
    );
  });

  it.each([
    ['firstName', { firstName: 'Beto' }],
    ['lastName', { lastName: null }],
    ['email', { email: 'otro@mail.mx' }],
    ['businessName', { businessName: 'Pérez SA' }],
    ['rfc', { rfc: 'PERR800101AB1' }],
    ['fiscalRegime', { fiscalRegime: '612' }],
    ['fiscalZipCode', { fiscalZipCode: '06600' }],
    ['billingAddress', { billingState: 'Jalisco' }],
    ['comments', { comments: 'Prefiere WhatsApp' }],
    ['globalPriceListId', { globalPriceListId: 'gpl-1' }],
    ['preferredPaymentMethod', { preferredPaymentMethod: 'CASH' }],
    ['phone', { phone: '5599999999' }],
    ['phone', { phoneCountryCode: '1' }],
  ] as Array<[string, Partial<LinkedCustomerRow>]>)(
    'reports %s when only it differs, with the other branch value',
    (key, over) => {
      const target = snap(over, 't-2');
      const keys = differingCustomerFields(snap(), target, withPhone);
      expect(keys).toEqual([key]);
      expect(differingCustomerValues(target, keys)).toEqual({
        [key]: target.fields[key as keyof typeof target.fields],
      });
    },
  );

  it('keeps the §6.1 order when several keys differ', () => {
    const target = snap(
      { comments: 'x', firstName: 'Beto', email: null, billingCity: 'Sur' },
      't-2',
    );
    expect(differingCustomerFields(snap(), target, withPhone)).toEqual([
      'firstName',
      'email',
      'billingAddress',
      'comments',
    ]);
  });

  it('compares the whole billing address block (any part differs → one key)', () => {
    const a = snap({ billingStreet: 'Reforma', billingZipCode: '06600' });
    const b = snap(
      { billingStreet: 'Reforma', billingZipCode: '06601' },
      't-2',
    );
    expect(differingCustomerFields(a, b, withPhone)).toEqual([
      'billingAddress',
    ]);
    expect(differingCustomerValues(b, ['billingAddress'])).toEqual({
      billingAddress: b.fields.billingAddress,
    });
    expect(b.fields.billingAddress).toMatchObject({
      billingStreet: 'Reforma',
      billingZipCode: '06601',
    });
  });

  it('treats blank and null, case of email / RFC and phone formatting as equal', () => {
    const a = snap({
      comments: '',
      email: 'Roberto@Mail.MX ',
      rfc: 'perr800101ab1',
      phone: '55 1234 5678',
      billingStreet: '  ',
    });
    const b = snap(
      {
        comments: null,
        email: 'roberto@mail.mx',
        rfc: 'PERR800101AB1',
        phone: '5512345678',
      },
      't-2',
    );
    expect(differingCustomerFields(a, b, withPhone)).toEqual([]);
  });

  it('omits phone when it is not compared (read:CustomerPhone missing in a branch)', () => {
    const target = snap({ phone: '5599999999', firstName: 'Beto' }, 't-2');
    const keys = differingCustomerFields(snap(), target, noPhone);
    expect(keys).toEqual(['firstName']);
    expect(differingCustomerValues(target, keys)).toEqual({
      firstName: 'Beto',
    });
    expect(differingCustomerValues(target, keys)).not.toHaveProperty('phone');
  });

  it('differs when one side has a phone and the other has none', () => {
    const target = snap({ phone: null, phoneCountryCode: null }, 't-2');
    expect(differingCustomerFields(snap(), target, withPhone)).toEqual([
      'phone',
    ]);
    expect(differingCustomerValues(target, ['phone'])).toEqual({
      phone: null,
    });
  });
});

describe('differingCustomerValues', () => {
  it('returns only the given keys and ignores unknown ones', () => {
    const target = snap({ firstName: 'Beto', comments: 'x' }, 't-2');
    expect(
      differingCustomerValues(target, ['comments', 'creditLimitCents']),
    ).toEqual({ comments: 'x' });
  });
});

describe('customerFieldPatch (T8, doc 76 §6.1 → PATCH /customers/:id body)', () => {
  it('maps a scalar key to its UpdateCustomerDto field (null clears)', () => {
    expect(customerFieldPatch('firstName', 'Beto')).toEqual({
      firstName: 'Beto',
    });
    expect(customerFieldPatch('comments', null)).toEqual({ comments: null });
    expect(customerFieldPatch('rfc', 'PERR800101AB1')).toEqual({
      rfc: 'PERR800101AB1',
    });
  });

  it('writes the country code and the number of phone together', () => {
    expect(
      customerFieldPatch('phone', {
        phoneCountryCode: '52',
        phone: '5512345678',
      }),
    ).toEqual({ phoneCountryCode: '52', phone: '5512345678' });
    expect(customerFieldPatch('phone', null)).toEqual({
      phoneCountryCode: null,
      phone: null,
    });
  });

  it('writes the 8 billing* fields of billingAddress together', () => {
    const value = Object.fromEntries(
      LINKED_BILLING_PARTS.map((p) => [p, null]),
    ) as Record<string, string | null>;
    value.billingStreet = 'Reforma';
    expect(customerFieldPatch('billingAddress', value)).toEqual(value);
    expect(Object.keys(customerFieldPatch('billingAddress', null))).toEqual([
      ...LINKED_BILLING_PARTS,
    ]);
    expect(LINKED_BILLING_PARTS).toHaveLength(8);
  });

  it('has no PATCH field for preferredPaymentMethod (written by the apply store)', () => {
    expect(customerFieldPatch('preferredPaymentMethod', 'CARD')).toEqual({});
  });
});
