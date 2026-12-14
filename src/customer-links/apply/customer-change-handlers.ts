/**
 * linked-customers / T8 (S2, S8, doc 76 §6.1) — the handlers of the customer
 * change keys (registry: CUSTOMER_CHANGE_HANDLERS):
 *
 *   - `<field>` of LINKED_CUSTOMER_FIELDS → PATCH /customers/:id
 *     (CustomersService.update); `phone` = country code + number together,
 *     `billingAddress` = the 8 `billing*` fields together.
 *     `preferredPaymentMethod` has no PATCH field: written by the apply store
 *     in the same target transaction (like the copies' `commercial` group);
 *   - `addAddress:<source address id>` → POST /customers/:id/addresses: adds
 *     a COPY there; never edits nor deletes the ones there. Already there
 *     (UNCHANGED) when an IDENTICAL address exists: every text part equal
 *     after trimming, collapsing inner spaces and ignoring case (blank =
 *     null), and the same coordinates (both null or both equal);
 *   - `addPet:<source pet id>` → POST /customers/:id/pets (an ACTIVE pet).
 *     Already there (UNCHANGED) when an ACTIVE pet with the same `nameKey`
 *     (petNameKey: accents, case and spaces folded) exists;
 *   - `archiveCustomer` / `restoreCustomer` → POST /customers/:id/archive |
 *     restore.
 *
 * Permissions in the target mirror those routes (customers.controller.ts,
 * customer-pets.controller.ts): PATCH, POST addresses, POST pets, archive and
 * restore all need exactly `update:Customer`. Never money (S8): no handler
 * reads or writes credit, store credit, `isTrusted` or sales.
 */
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { petNameKey } from '../../customer-pets/domain/customer-pet-rules';
import {
  LINKED_CUSTOMER_FIELDS,
  customerFieldPatch,
  sameCustomerValue,
  type LinkedCustomerField,
} from '../linked-read/linked-customer-fields';
import type {
  AddressView,
  CustomerApplySnapshot,
  CustomerChange,
  CustomerChangeHandler,
  CustomerPermission,
  LinkedAddress,
  LinkedPet,
  PetView,
} from './customer-change.types';

const UPDATE_CUSTOMER: readonly CustomerPermission[] = [['update', 'Customer']];

/**
 * The ONE per-key permission check of a target branch, shared by preview
 * (`skipReason`) and apply (NO_PERMISSION).
 */
export const permittedIn = (
  changes: readonly CustomerChange[],
  ability: AppAbility,
): boolean =>
  changes.every((c) =>
    c.handler
      .permissions(c)
      .every(([action, subject]) => ability.can(action, subject)),
  );

const isField = (key: string): key is LinkedCustomerField =>
  (LINKED_CUSTOMER_FIELDS as readonly string[]).includes(key);

export function addressView(a: LinkedAddress): AddressView {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { id, ...view } = a;
  return view;
}

export function petView(p: LinkedPet): PetView {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { id, ...view } = p;
  return view;
}

const ADDRESS_TEXT = [
  'street',
  'exteriorNumber',
  'interiorNumber',
  'zipCode',
  'neighborhood',
  'municipality',
  'city',
  'state',
  'visualReferences',
  'carrierPhone',
  'label',
] as const;

const folded = (value: unknown): string | null =>
  typeof value === 'string'
    ? value.trim().replace(/\s+/g, ' ').toLowerCase() || null
    : null;

/** «Identical» address (see the header). */
export function identicalAddress(
  a: AddressView | null | undefined,
  b: AddressView | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    ADDRESS_TEXT.every((k) => folded(a[k]) === folded(b[k])) &&
    (a.latitude ?? null) === (b.latitude ?? null) &&
    (a.longitude ?? null) === (b.longitude ?? null)
  );
}

const samePetName = (a: unknown, b: unknown): boolean => {
  const x = (a as PetView | null)?.name;
  const y = (b as PetView | null)?.name;
  return (
    typeof x === 'string' &&
    typeof y === 'string' &&
    petNameKey(x) === petNameKey(y)
  );
};

const fieldHandler: CustomerChangeHandler = {
  kind: 'field',
  parse: (key) => (isField(key) ? { key, kind: 'field', field: key } : null),
  isPhone: (c) => c.field === 'phone',
  needs: () => ({}),
  read: (snap, c) => snap.customer.fields[c.field as LinkedCustomerField],
  sourceProblem: () => null,
  same: (c, a, b) => sameCustomerValue(c.field as LinkedCustomerField, a, b),
  permissions: () => UPDATE_CUSTOMER,
  write: (c, value) =>
    c.field === 'preferredPaymentMethod'
      ? [
          {
            op: 'paymentMethod',
            value: typeof value === 'string' ? value.trim() || null : null,
          },
        ]
      : [
          {
            op: 'update',
            dto: customerFieldPatch(c.field as LinkedCustomerField, value),
          },
        ],
};

const ADD_ADDRESS = /^addAddress:([^:]+)$/;
const ADD_PET = /^addPet:([^:]+)$/;

const addAddressHandler: CustomerChangeHandler = {
  kind: 'addAddress',
  parse: (key) => {
    const m = ADD_ADDRESS.exec(key);
    return m ? { key, kind: 'addAddress', sourceId: m[1] } : null;
  },
  isPhone: () => false,
  needs: () => ({ addresses: true }),
  read: (snap, c) => {
    const there = snap.addresses.find((a) =>
      identicalAddress(addressView(a), c.address),
    );
    return there ? addressView(there) : null;
  },
  readSource: (_snap, c) => c.address ?? null,
  sourceProblem: (snap, c) =>
    snap.addresses.some((a) => a.id === c.sourceId)
      ? null
      : `changes: "${c.key}" is not an address of this customer`,
  bind: (snap, c) => {
    const a = snap.addresses.find((x) => x.id === c.sourceId);
    return a ? { address: addressView(a) } : {};
  },
  same: (_c, a, b) => identicalAddress(a as AddressView, b as AddressView),
  permissions: () => UPDATE_CUSTOMER,
  write: (_c, value) => [{ op: 'addAddress', address: value as AddressView }],
};

const addPetHandler: CustomerChangeHandler = {
  kind: 'addPet',
  parse: (key) => {
    const m = ADD_PET.exec(key);
    return m ? { key, kind: 'addPet', sourceId: m[1] } : null;
  },
  isPhone: () => false,
  needs: () => ({ pets: true }),
  read: (snap, c) => {
    const there = snap.pets.find((p) => samePetName(petView(p), c.pet));
    return there ? petView(there) : null;
  },
  readSource: (_snap, c) => c.pet ?? null,
  sourceProblem: (snap, c) =>
    snap.pets.some((p) => p.id === c.sourceId)
      ? null
      : `changes: "${c.key}" is not an active pet of this customer`,
  bind: (snap, c) => {
    const p = snap.pets.find((x) => x.id === c.sourceId);
    return p ? { pet: petView(p) } : {};
  },
  same: (_c, a, b) => samePetName(a, b),
  permissions: () => UPDATE_CUSTOMER,
  write: (_c, value) => [{ op: 'addPet', pet: value as PetView }],
};

const archiveState = (
  kind: 'archiveCustomer' | 'restoreCustomer',
): CustomerChangeHandler => ({
  kind,
  parse: (key) => (key === kind ? { key, kind } : null),
  isPhone: () => false,
  needs: () => ({}),
  read: (snap) => snap.customer.archived,
  readSource: () => kind === 'archiveCustomer',
  sourceProblem: () => null,
  same: (_c, a, b) => a === b,
  permissions: () => UPDATE_CUSTOMER,
  write: (_c, _value, actorId) =>
    kind === 'archiveCustomer'
      ? [{ op: 'archive', actorId }]
      : [{ op: 'restore' }],
});

export const CUSTOMER_CHANGE_HANDLERS: readonly CustomerChangeHandler[] = [
  fieldHandler,
  addAddressHandler,
  addPetHandler,
  archiveState('archiveCustomer'),
  archiveState('restoreCustomer'),
];

// ── Delegates (so callers never touch `change.handler` directly) ──

export const readTarget = (c: CustomerChange, snap: CustomerApplySnapshot) =>
  c.handler.read(snap, c) ?? null;

export const readSource = (c: CustomerChange, snap: CustomerApplySnapshot) =>
  (c.handler.readSource ?? c.handler.read)(snap, c) ?? null;

export const sameValue = (c: CustomerChange, a: unknown, b: unknown) =>
  c.handler.same(c, a, b);

export const sourceProblem = (
  c: CustomerChange,
  snap: CustomerApplySnapshot,
): string | null => c.handler.sourceProblem(snap, c);

/** Merges what the key takes from the source into the change (in place). */
export function bindSource(c: CustomerChange, snap: CustomerApplySnapshot) {
  if (c.handler.bind) Object.assign(c, c.handler.bind(snap, c));
}

export const writeOps = (c: CustomerChange, value: unknown, actorId: string) =>
  c.handler.write(c, value, actorId);

export const isPhoneKey = (c: CustomerChange) => c.handler.isPhone(c);

/** The snapshot extras the keys need. */
export function needsOf(changes: readonly CustomerChange[]) {
  const needs = { addresses: false, pets: false };
  for (const c of changes) {
    const n = c.handler.needs(c);
    needs.addresses ||= !!n.addresses;
    needs.pets ||= !!n.pets;
  }
  return needs;
}
