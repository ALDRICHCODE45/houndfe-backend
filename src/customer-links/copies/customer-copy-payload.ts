/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §4.1) — the pure part of a
 * customer copy to other branches:
 *
 *   - `resolveInclude`: include groups with their defaults (all but
 *     `commercial`);
 *   - `assertCustomerCopyTargets` / `assertCustomerCopyItems`: request-level
 *     400s, raised before anything is read or written;
 *   - `buildCustomerCopy`: the CreateCustomerDto of the copy (validated like
 *     POST /customers), the pets to create through the normal pet path, and
 *     the field keys for the audit row (doc 76 §6.1 names);
 *   - `copyMatchKeys`: what the target is searched by (phone pairs as the
 *     bot normalizes them, the trimmed lower e-mail) — only when `data` is
 *     copied;
 *   - `classifyCustomerCopyError`: what the create path threw → reason.
 *
 * Never copied (S8): credit (`creditEnabled`, limit, days, note), store
 * credit, `isTrusted`, archive state. They are not part of SourceCustomer
 * and are never written to the DTO: what is not read cannot leak.
 */
import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import { phoneLookupPairs } from '../../chatbot-requests/domain/canonical-phone';
import {
  CustomerPetError,
  CustomerPetValidationError,
} from '../../customer-pets/domain/customer-pet-error';
import type { PetCreateInput } from '../../customer-pets/domain/customer-pet.types';
import { CreateCustomerDto } from '../../customers/dto/create-customer.dto';
import type { CreateAddressDto } from '../../customers/dto/address.dto';
import {
  DomainError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import {
  DEFAULT_INCLUDE,
  ON_DUPLICATE,
  type CopyInclude,
  type CustomerCopyItem,
  type CustomerCopyTarget,
  type SourceCustomer,
} from './customer-copy.types';

export const LINKED_TARGET_IS_SOURCE = 'LINKED_TARGET_IS_SOURCE';
export const LINKED_TARGET_DUPLICATE = 'LINKED_TARGET_DUPLICATE';
export const MAX_COPY_TARGETS = 50;
export const MAX_COPY_ITEMS = 200;

const INCLUDE_KEYS = Object.keys(DEFAULT_INCLUDE) as Array<keyof CopyInclude>;

/** A copy that does not fit POST /customers in the target (→ VALIDATION). */
export class CopyValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CopyValidationError';
  }
}

export function resolveInclude(
  include: Partial<CopyInclude> | undefined | null,
): CopyInclude {
  const out = { ...DEFAULT_INCLUDE };
  for (const key of INCLUDE_KEYS) {
    const value = include?.[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

export function assertCustomerCopyTargets(
  sourceTenantId: string,
  targets: readonly CustomerCopyTarget[],
): void {
  if (!Array.isArray(targets as unknown) || targets.length === 0) {
    throw new InvalidArgumentError('targets: must be a non-empty list');
  }
  if (targets.length > MAX_COPY_TARGETS) {
    throw new InvalidArgumentError(
      `targets: at most ${MAX_COPY_TARGETS} branches per customer`,
    );
  }
  const seen = new Set<string>();
  targets.forEach((target, i) => {
    const label = `targets[${i}]`;
    if (typeof target?.tenantId !== 'string' || !target.tenantId.trim()) {
      throw new InvalidArgumentError(`${label}.tenantId: is required`);
    }
    if (target.tenantId === sourceTenantId) {
      throw new InvalidArgumentError(
        `${label}.tenantId: the current branch cannot be a target`,
        LINKED_TARGET_IS_SOURCE,
      );
    }
    if (seen.has(target.tenantId)) {
      throw new InvalidArgumentError(
        `${label}.tenantId: the branch "${target.tenantId}" is listed twice`,
        LINKED_TARGET_DUPLICATE,
      );
    }
    seen.add(target.tenantId);
    if (
      target.onDuplicate !== undefined &&
      !(ON_DUPLICATE as readonly string[]).includes(target.onDuplicate)
    ) {
      throw new InvalidArgumentError(
        `${label}.onDuplicate: must be one of ${ON_DUPLICATE.join(', ')}`,
      );
    }
    for (const key of INCLUDE_KEYS) {
      const value = target.include?.[key];
      if (value !== undefined && typeof value !== 'boolean') {
        throw new InvalidArgumentError(
          `${label}.include.${key}: must be a boolean`,
        );
      }
    }
  });
}

/** Every item is checked before the first copy (nothing half-written). */
export function assertCustomerCopyItems(
  sourceTenantId: string,
  items: readonly CustomerCopyItem[],
): void {
  if (!Array.isArray(items as unknown) || items.length === 0) {
    throw new InvalidArgumentError('items: must be a non-empty list');
  }
  if (items.length > MAX_COPY_ITEMS) {
    throw new InvalidArgumentError(
      `items: at most ${MAX_COPY_ITEMS} customers per request`,
    );
  }
  items.forEach((item) =>
    assertCustomerCopyTargets(sourceTenantId, item.targets),
  );
}

export interface PetCopyPlan {
  sourcePetId: string;
  input: PetCreateInput;
}

export interface CustomerCopyPlan {
  /** Exactly what POST /customers would receive. */
  dto: CreateCustomerDto;
  /** Active pets, created through CustomerPetsService.create. */
  pets: PetCopyPlan[];
  /**
   * `commercial`: POST /customers has no field for it, so the link
   * transaction writes it on the copy (null = nothing to write).
   */
  preferredPaymentMethod: string | null;
  /** Doc 76 §6.1 key names copied (audit row; never values). */
  fields: string[];
}

/** Sets `key` only for a value (null / blank stay out of the DTO). */
function put<T extends object>(target: T, key: keyof T, value: unknown) {
  if (value === null || value === undefined) return;
  if (typeof value === 'string' && value.trim() === '') return;
  (target as Record<string, unknown>)[key as string] = value;
}

function addressDto(a: SourceCustomer['addresses'][number]): CreateAddressDto {
  const dto = { street: a.street } as CreateAddressDto;
  put(dto, 'exteriorNumber', a.exteriorNumber);
  put(dto, 'interiorNumber', a.interiorNumber);
  put(dto, 'zipCode', a.zipCode);
  put(dto, 'neighborhood', a.neighborhood);
  put(dto, 'municipality', a.municipality);
  put(dto, 'city', a.city);
  put(dto, 'state', a.state);
  put(dto, 'visualReferences', a.visualReferences);
  put(dto, 'carrierPhone', a.carrierPhone);
  put(dto, 'label', a.label);
  if (a.latitude !== null && a.longitude !== null) {
    dto.latitude = a.latitude;
    dto.longitude = a.longitude;
  }
  return dto;
}

function petInput(p: SourceCustomer['pets'][number]): PetCreateInput {
  const input: PetCreateInput = { name: p.name, species: p.species };
  put(input, 'speciesOther', p.speciesOther);
  put(input, 'breed', p.breed);
  put(input, 'size', p.size);
  if (p.birthDate) {
    input.birthDate = p.birthDate;
    input.birthDatePrecision = p.birthDatePrecision ?? 'EXACT';
  }
  put(input, 'allergies', p.allergies);
  put(input, 'notes', p.notes);
  return input;
}

/** class-validator messages with their property path (`addresses.0.street`). */
function messagesOf(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((e) => {
    const path = prefix ? `${prefix}.${e.property}` : e.property;
    return [
      ...Object.values(e.constraints ?? {}).map((m) => `${path}: ${m}`),
      ...messagesOf(e.children ?? [], path),
    ];
  });
}

/**
 * The copy of `source` with the groups of `include`. `firstName` is always
 * sent (POST /customers requires it), even with `data` off. Throws
 * CopyValidationError when the result would not pass POST /customers'
 * validation (data the source holds from older paths).
 */
export function buildCustomerCopy(
  source: SourceCustomer,
  include: CopyInclude,
): CustomerCopyPlan {
  const dto = { firstName: source.firstName } as CreateCustomerDto;
  const fields = ['firstName'];
  if (include.data) {
    put(dto, 'lastName', source.lastName);
    if (source.phone) {
      put(dto, 'phoneCountryCode', source.phoneCountryCode);
      put(dto, 'phone', source.phone);
    }
    put(dto, 'email', source.email);
    fields.push('lastName', 'phone', 'email');
  }
  if (include.fiscal) {
    put(dto, 'businessName', source.businessName);
    put(dto, 'fiscalZipCode', source.fiscalZipCode);
    put(dto, 'rfc', source.rfc);
    put(dto, 'fiscalRegime', source.fiscalRegime);
    put(dto, 'billingStreet', source.billingStreet);
    put(dto, 'billingExteriorNumber', source.billingExteriorNumber);
    put(dto, 'billingInteriorNumber', source.billingInteriorNumber);
    put(dto, 'billingZipCode', source.billingZipCode);
    put(dto, 'billingNeighborhood', source.billingNeighborhood);
    put(dto, 'billingMunicipality', source.billingMunicipality);
    put(dto, 'billingCity', source.billingCity);
    put(dto, 'billingState', source.billingState);
    fields.push(
      'businessName',
      'rfc',
      'fiscalRegime',
      'fiscalZipCode',
      'billingAddress',
    );
  }
  let preferredPaymentMethod: string | null = null;
  if (include.commercial) {
    put(dto, 'globalPriceListId', source.globalPriceListId);
    preferredPaymentMethod = source.preferredPaymentMethod?.trim() || null;
    fields.push('globalPriceListId', 'preferredPaymentMethod');
  }
  if (include.notes) {
    put(dto, 'comments', source.comments);
    fields.push('comments');
  }
  if (include.addresses && source.addresses.length) {
    dto.addresses = source.addresses.map(addressDto);
    fields.push(...source.addresses.map((a) => `addAddress:${a.id}`));
  }
  const pets = include.pets
    ? source.pets.map((p) => ({ sourcePetId: p.id, input: petInput(p) }))
    : [];
  fields.push(...pets.map((p) => `addPet:${p.sourcePetId}`));

  const errors = validateSync(plainToInstance(CreateCustomerDto, dto), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length) {
    throw new CopyValidationError(
      'VALIDATION_ERROR',
      messagesOf(errors).join('; ') || 'The customer does not fit the target',
    );
  }
  return { dto, pets, preferredPaymentMethod, fields };
}

export interface CopyMatchKeys {
  /** Exact stored `(phoneCountryCode, phone)` forms of the source phone. */
  phonePairs: Array<{ phoneCountryCode: string; phone: string }>;
  /** Trimmed, lower case; null when there is none. */
  email: string | null;
}

/**
 * What the target is searched by: only what the copy would carry. Without
 * `data` nothing is copied to match (→ just create). A phone without a
 * country code has no canonical form (the bot's rule) and is not matched.
 */
export function copyMatchKeys(
  source: SourceCustomer,
  include: CopyInclude,
): CopyMatchKeys {
  if (!include.data) return { phonePairs: [], email: null };
  const phonePairs =
    source.phoneCountryCode && source.phone
      ? phoneLookupPairs(source.phoneCountryCode, source.phone)
      : [];
  const email = source.email?.trim().toLowerCase() || null;
  return { phonePairs, email };
}

export type CopyErrorKind =
  | { kind: 'VALIDATION'; code: string; message: string }
  | { kind: 'UNEXPECTED' };

/** What the customer / pet create path threw in the target → reason. */
export function classifyCustomerCopyError(error: unknown): CopyErrorKind {
  if (error instanceof CopyValidationError) {
    return { kind: 'VALIDATION', code: error.code, message: error.message };
  }
  if (error instanceof CustomerPetValidationError) {
    return {
      kind: 'VALIDATION',
      code: 'VALIDATION_ERROR',
      message: error.fields
        .map((f) => `pets.${f.field}: ${f.message}`)
        .join('; '),
    };
  }
  if (error instanceof CustomerPetError) {
    return { kind: 'VALIDATION', code: error.code, message: error.message };
  }
  if (error instanceof DomainError) {
    return { kind: 'VALIDATION', code: error.code, message: error.message };
  }
  if (error instanceof HttpException && error.getStatus() < 500) {
    return {
      kind: 'VALIDATION',
      code: 'VALIDATION_ERROR',
      message: error.message,
    };
  }
  return { kind: 'UNEXPECTED' };
}
