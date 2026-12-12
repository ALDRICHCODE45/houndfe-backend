/**
 * linked-customers / T8 (S2, S8, doc 76 §6) — runs the writes of ONE target
 * branch, in the caller's open transaction of that branch, as the person
 * (the caller's CLS scope), in this order:
 *
 *   1. one CustomersService.update (PATCH /customers/:id) with every field
 *      key merged, its body validated like the route (UpdateCustomerDto,
 *      whitelist) — never a credit key nor `isTrusted` (S8);
 *   2. `preferredPaymentMethod` (no PATCH field; CustomerApplyStore);
 *   3. each address, validated like POST /customers/:id/addresses
 *      (CreateAddressDto) and inserted with the service's normalization by
 *      CustomerApplyStore.createAddressInTx — CustomersService.addAddress
 *      writes with the ROOT client, outside the ambient transaction, so it
 *      could not roll back (and would wait on the row lock held here);
 *   4. each pet through CustomerPetsService.create (POST
 *      /customers/:id/pets: its validation, ACTIVE limit and customer lock);
 *   5. CustomersService.archive / restore (POST /customers/:id/archive |
 *      restore).
 *
 * CustomersService.update / archive / restore and the pet repository read
 * and write through TenantPrismaService.getClient() and open their work with
 * runInTransaction, both of which JOIN the ambient transaction: everything
 * commits or rolls back with the caller's (all-or-nothing per branch).
 * Refuses to run without that transaction.
 */
import { Injectable } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import { CustomerPetsService } from '../../customer-pets/application/customer-pets.service';
import type { PetCreateInput } from '../../customer-pets/domain/customer-pet.types';
import { CustomersService } from '../../customers/customers.service';
import { CreateAddressDto } from '../../customers/dto/address.dto';
import { UpdateCustomerDto } from '../../customers/dto/update-customer.dto';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { CustomerApplyStore } from './customer-apply.store';
import type {
  AddressView,
  CustomerWriteOp,
  PetView,
} from './customer-change.types';

type Op<K extends CustomerWriteOp['op']> = Extract<CustomerWriteOp, { op: K }>;

const VALIDATION_ERROR = 'VALIDATION_ERROR';

function messagesOf(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((e) => {
    const path = prefix ? `${prefix}.${e.property}` : e.property;
    return [
      ...Object.values(e.constraints ?? {}).map((m) => `${path}: ${m}`),
      ...messagesOf(e.children ?? [], path),
    ];
  });
}

/** Validated like the route's global ValidationPipe (whitelist). */
function validated<T extends object>(
  cls: new () => T,
  body: object,
  label: string,
): T {
  const dto = plainToInstance(cls, body);
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length) {
    throw new InvalidArgumentError(
      `${label}: ${messagesOf(errors).join('; ')}`,
      VALIDATION_ERROR,
    );
  }
  return dto;
}

/** Only the parts with a value (blank and null stay out, like the copies). */
function present(view: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(view).filter(
      ([, v]) =>
        v !== null && v !== undefined && !(typeof v === 'string' && !v.trim()),
    ),
  );
}

function addressBody(a: AddressView): object {
  const body = present({ ...a, latitude: null, longitude: null });
  if (a.latitude !== null && a.longitude !== null) {
    Object.assign(body, { latitude: a.latitude, longitude: a.longitude });
  }
  return { ...body, street: a.street };
}

function petInput(p: PetView): PetCreateInput {
  const input = present({
    name: p.name,
    species: p.species,
    speciesOther: p.speciesOther,
    breed: p.breed,
    size: p.size,
    allergies: p.allergies,
    notes: p.notes,
  }) as unknown as PetCreateInput;
  if (p.birthDate) {
    input.birthDate = p.birthDate;
    input.birthDatePrecision = (p.birthDatePrecision ??
      'EXACT') as PetCreateInput['birthDatePrecision'];
  }
  return input;
}

@Injectable()
export class CustomerApplyExecutor {
  constructor(
    private readonly customers: CustomersService,
    private readonly pets: CustomerPetsService,
    private readonly store: CustomerApplyStore,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  async run(
    customerId: string,
    ops: readonly CustomerWriteOp[],
  ): Promise<void> {
    if (!ops.length) return;
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error(
        'linked apply writes must run inside the target transaction',
      );
    }
    const tenantId = this.tenantPrisma.getTenantId();
    const of = <K extends CustomerWriteOp['op']>(kind: K) =>
      ops.filter((o): o is Op<K> => o.op === kind);

    const patch = of('update').reduce<Record<string, string | null>>(
      (dto, o) => ({ ...dto, ...o.dto }),
      {},
    );
    if (Object.keys(patch).length) {
      const dto = validated(UpdateCustomerDto, patch, 'customer');
      await this.customers.update(customerId, dto);
    }

    for (const o of of('paymentMethod')) {
      await this.store.setPaymentMethodInTx(tenantId, customerId, o.value);
    }

    for (const o of of('addAddress')) {
      const dto = validated(
        CreateAddressDto,
        addressBody(o.address),
        'address',
      );
      await this.store.createAddressInTx(tenantId, customerId, dto);
    }

    for (const o of of('addPet')) {
      await this.pets.create(customerId, petInput(o.pet), 'POS');
    }

    for (const o of of('archive')) {
      await this.customers.archive(customerId, o.actorId);
    }
    if (of('restore').length) await this.customers.restore(customerId);
  }
}
