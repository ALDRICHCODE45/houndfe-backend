/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §4.1) — the pure part of a
 * customer copy: include defaults, request-level 400s, what each include
 * group carries (and what is never copied), match keys, error mapping.
 */
import { BadRequestException } from '@nestjs/common';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  CustomerPetError,
  CustomerPetValidationError,
} from '../../customer-pets/domain/customer-pet-error';
import {
  assertCustomerCopyItems,
  assertCustomerCopyTargets,
  buildCustomerCopy,
  classifyCustomerCopyError,
  CopyValidationError,
  copyMatchKeys,
  resolveInclude,
  type CustomerCopyPlan,
} from './customer-copy-payload';
import {
  DEFAULT_INCLUDE,
  type CopyInclude,
  type SourceCustomer,
} from './customer-copy.types';

const ALL: CopyInclude = {
  data: true,
  fiscal: true,
  commercial: true,
  notes: true,
  addresses: true,
  pets: true,
};
const NONE: CopyInclude = {
  data: false,
  fiscal: false,
  commercial: false,
  notes: false,
  addresses: false,
  pets: false,
};

function source(over: Partial<SourceCustomer> = {}): SourceCustomer {
  return {
    tenantId: 'centro',
    id: 'c-src',
    firstName: 'Roberto',
    lastName: 'Pérez',
    phoneCountryCode: '52',
    phone: '5512345678',
    email: 'roberto@mail.mx',
    comments: 'Prefiere tarde',
    globalPriceListId: 'gpl-mayoreo',
    preferredPaymentMethod: 'CARD',
    businessName: 'Roberto SA',
    fiscalZipCode: '06000',
    rfc: 'PERR800101AB1',
    fiscalRegime: '612',
    billingStreet: 'Reforma',
    billingExteriorNumber: '10',
    billingInteriorNumber: null,
    billingZipCode: '06000',
    billingNeighborhood: 'Centro',
    billingMunicipality: 'Cuauhtémoc',
    billingCity: 'CDMX',
    billingState: 'Ciudad de México',
    addresses: [
      {
        id: 'a-1',
        street: 'Calle 1',
        exteriorNumber: '5',
        interiorNumber: null,
        zipCode: '01000',
        neighborhood: null,
        municipality: null,
        city: 'CDMX',
        state: null,
        visualReferences: 'Portón azul',
        carrierPhone: null,
        label: 'Casa',
        latitude: 19.4,
        longitude: -99.1,
      },
    ],
    pets: [
      {
        id: 'p-1',
        name: 'Firulais',
        species: 'DOG',
        speciesOther: null,
        breed: 'Mestizo',
        size: 'MEDIUM',
        birthDate: '2020-05-01',
        birthDatePrecision: 'MONTH',
        allergies: null,
        notes: 'Muerde',
      },
      {
        id: 'p-2',
        name: 'Michi',
        species: 'OTHER',
        speciesOther: 'Hurón',
        breed: null,
        size: null,
        birthDate: null,
        birthDatePrecision: null,
        allergies: 'Pollo',
        notes: null,
      },
    ],
    ...over,
  };
}

describe('resolveInclude', () => {
  it('defaults to everything except commercial', () => {
    expect(resolveInclude(undefined)).toEqual(DEFAULT_INCLUDE);
    expect(DEFAULT_INCLUDE).toEqual({ ...ALL, commercial: false });
  });

  it('keeps what was sent and defaults the rest', () => {
    expect(resolveInclude({ commercial: true, pets: false })).toEqual({
      ...ALL,
      pets: false,
    });
  });
});

describe('assertCustomerCopyTargets (request-level 400s)', () => {
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return (error as InvalidArgumentError).code;
    }
    return null;
  };

  it('refuses the session branch as a target', () => {
    expect(
      code(() => assertCustomerCopyTargets('centro', [{ tenantId: 'centro' }])),
    ).toBe('LINKED_TARGET_IS_SOURCE');
  });

  it('refuses a branch listed twice', () => {
    expect(
      code(() =>
        assertCustomerCopyTargets('centro', [
          { tenantId: 'norte' },
          { tenantId: 'norte', onDuplicate: 'CREATE' },
        ]),
      ),
    ).toBe('LINKED_TARGET_DUPLICATE');
  });

  it('refuses more than 50 targets, an empty list and a bad onDuplicate', () => {
    const many = Array.from({ length: 51 }, (_, i) => ({ tenantId: `t${i}` }));
    expect(() => assertCustomerCopyTargets('centro', many)).toThrow(
      InvalidArgumentError,
    );
    expect(() => assertCustomerCopyTargets('centro', [])).toThrow(
      InvalidArgumentError,
    );
    expect(() =>
      assertCustomerCopyTargets('centro', [
        { tenantId: 'norte', onDuplicate: 'MERGE' as never },
      ]),
    ).toThrow(InvalidArgumentError);
    expect(() =>
      assertCustomerCopyTargets('centro', [
        { tenantId: 'norte', include: { pets: 'yes' as never } },
      ]),
    ).toThrow(InvalidArgumentError);
  });

  it('accepts 50 distinct targets', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({ tenantId: `t${i}` }));
    expect(() => assertCustomerCopyTargets('centro', fifty)).not.toThrow();
  });
});

describe('assertCustomerCopyItems', () => {
  it('refuses more than 200 items and validates every item before any copy', () => {
    const item = { sourceCustomerId: 'c', targets: [{ tenantId: 'norte' }] };
    expect(() =>
      assertCustomerCopyItems(
        'centro',
        Array.from({ length: 201 }, () => item),
      ),
    ).toThrow(InvalidArgumentError);
    expect(() =>
      assertCustomerCopyItems(
        'centro',
        Array.from({ length: 200 }, () => item),
      ),
    ).not.toThrow();
    expect(() =>
      assertCustomerCopyItems('centro', [
        item,
        { sourceCustomerId: 'd', targets: [{ tenantId: 'centro' }] },
      ]),
    ).toThrow(InvalidArgumentError);
  });
});

describe('buildCustomerCopy', () => {
  it('copies every group when everything is included', () => {
    const plan = buildCustomerCopy(source(), ALL);
    expect(plan.dto).toEqual({
      firstName: 'Roberto',
      lastName: 'Pérez',
      phoneCountryCode: '52',
      phone: '5512345678',
      email: 'roberto@mail.mx',
      businessName: 'Roberto SA',
      fiscalZipCode: '06000',
      rfc: 'PERR800101AB1',
      fiscalRegime: '612',
      billingStreet: 'Reforma',
      billingExteriorNumber: '10',
      billingZipCode: '06000',
      billingNeighborhood: 'Centro',
      billingMunicipality: 'Cuauhtémoc',
      billingCity: 'CDMX',
      billingState: 'Ciudad de México',
      globalPriceListId: 'gpl-mayoreo',
      comments: 'Prefiere tarde',
      addresses: [
        {
          street: 'Calle 1',
          exteriorNumber: '5',
          zipCode: '01000',
          city: 'CDMX',
          visualReferences: 'Portón azul',
          label: 'Casa',
          latitude: 19.4,
          longitude: -99.1,
        },
      ],
    });
    expect(plan.preferredPaymentMethod).toBe('CARD');
    expect(plan.pets).toEqual([
      {
        sourcePetId: 'p-1',
        input: {
          name: 'Firulais',
          species: 'DOG',
          breed: 'Mestizo',
          size: 'MEDIUM',
          birthDate: '2020-05-01',
          birthDatePrecision: 'MONTH',
          notes: 'Muerde',
        },
      },
      {
        sourcePetId: 'p-2',
        input: {
          name: 'Michi',
          species: 'OTHER',
          speciesOther: 'Hurón',
          allergies: 'Pollo',
        },
      },
    ]);
    expect(plan.fields).toEqual([
      'firstName',
      'lastName',
      'phone',
      'email',
      'businessName',
      'rfc',
      'fiscalRegime',
      'fiscalZipCode',
      'billingAddress',
      'globalPriceListId',
      'preferredPaymentMethod',
      'comments',
      'addAddress:a-1',
      'addPet:p-1',
      'addPet:p-2',
    ]);
  });

  it('never carries credit, store credit, isTrusted nor archive state (S8)', () => {
    const tainted = {
      ...source(),
      creditEnabled: true,
      creditLimitCents: 50000,
      creditDays: 30,
      creditNote: 'ok',
      storeCreditBalanceCents: 9000,
      isTrusted: true,
      archivedAt: new Date(),
      archivedBy: 'u',
    } as unknown as SourceCustomer;
    const plan = buildCustomerCopy(tainted, ALL);
    for (const key of [
      'creditEnabled',
      'creditLimitCents',
      'creditDays',
      'creditNote',
      'storeCreditBalanceCents',
      'isTrusted',
      'archivedAt',
      'archivedBy',
    ]) {
      expect(plan.dto).not.toHaveProperty(key);
    }
  });

  it('defaults: no commercial group', () => {
    const plan = buildCustomerCopy(source(), resolveInclude(undefined));
    expect(plan.dto).not.toHaveProperty('globalPriceListId');
    expect(plan.preferredPaymentMethod).toBeNull();
    expect(plan.fields).not.toContain('globalPriceListId');
  });

  it('with only the name (every group off) the copy keeps the first name, required by create', () => {
    const plan: CustomerCopyPlan = buildCustomerCopy(source(), NONE);
    expect(plan.dto).toEqual({ firstName: 'Roberto' });
    expect(plan.pets).toEqual([]);
    expect(plan.preferredPaymentMethod).toBeNull();
    expect(plan.fields).toEqual(['firstName']);
  });

  it.each([
    ['fiscal', ['businessName', 'rfc', 'billingStreet', 'billingState']],
    ['notes', ['comments']],
    ['addresses', ['addresses']],
  ] as const)('%s off leaves its fields out', (group, keys) => {
    const plan = buildCustomerCopy(source(), { ...ALL, [group]: false });
    for (const key of keys) expect(plan.dto).not.toHaveProperty(key);
  });

  it('pets off: no pet', () => {
    expect(buildCustomerCopy(source(), { ...ALL, pets: false }).pets).toEqual(
      [],
    );
  });

  it('data off: no phone nor email; lastName out', () => {
    const plan = buildCustomerCopy(source(), { ...ALL, data: false });
    expect(plan.dto).not.toHaveProperty('phone');
    expect(plan.dto).not.toHaveProperty('email');
    expect(plan.dto).not.toHaveProperty('lastName');
    expect(plan.dto.firstName).toBe('Roberto');
  });

  it('answers VALIDATION when the source does not fit POST /customers', () => {
    expect(() =>
      buildCustomerCopy(source({ email: 'not-an-email' }), ALL),
    ).toThrow(CopyValidationError);
    try {
      buildCustomerCopy(source({ comments: 'x'.repeat(2001) }), ALL);
      fail('expected a validation error');
    } catch (error) {
      expect(error).toBeInstanceOf(CopyValidationError);
      expect((error as CopyValidationError).code).toBe('VALIDATION_ERROR');
      expect((error as CopyValidationError).message).toContain('comments');
    }
    // A field left out does not count.
    expect(() =>
      buildCustomerCopy(source({ comments: 'x'.repeat(2001) }), {
        ...ALL,
        notes: false,
      }),
    ).not.toThrow();
  });
});

describe('copyMatchKeys', () => {
  it('phone pairs (521 / 52 forms) and the trimmed lower e-mail with data', () => {
    const keys = copyMatchKeys(
      source({ phoneCountryCode: '521', email: '  Roberto@Mail.MX ' }),
      ALL,
    );
    expect(keys.email).toBe('roberto@mail.mx');
    expect(keys.phonePairs).toEqual(
      expect.arrayContaining([
        { phoneCountryCode: '52', phone: '5512345678' },
        { phoneCountryCode: '521', phone: '5512345678' },
        { phoneCountryCode: '52', phone: '15512345678' },
      ]),
    );
  });

  it('nothing to match without data, or without a phone country code', () => {
    expect(copyMatchKeys(source(), { ...ALL, data: false })).toEqual({
      phonePairs: [],
      email: null,
    });
    expect(
      copyMatchKeys(source({ phoneCountryCode: null, email: null }), ALL),
    ).toEqual({ phonePairs: [], email: null });
  });
});

describe('classifyCustomerCopyError', () => {
  it.each([
    [new CopyValidationError('VALIDATION_ERROR', 'bad'), 'VALIDATION_ERROR'],
    [new InvalidArgumentError('nope', 'SOME_CODE'), 'SOME_CODE'],
    [new CustomerPetError('PET_LIMIT_REACHED'), 'PET_LIMIT_REACHED'],
    [
      new CustomerPetValidationError([
        { field: 'name', rule: 'isNotEmpty', message: 'name empty' },
      ]),
      'VALIDATION_ERROR',
    ],
    [new BadRequestException('bad body'), 'VALIDATION_ERROR'],
  ])('%p → VALIDATION %s', (error, code) => {
    expect(classifyCustomerCopyError(error)).toEqual(
      expect.objectContaining({ kind: 'VALIDATION', code }),
    );
  });

  it('anything else is UNEXPECTED', () => {
    expect(classifyCustomerCopyError(new Error('boom'))).toEqual({
      kind: 'UNEXPECTED',
    });
  });
});
