/**
 * linked-customers / T8 (doc 76 §6.1) — the extension point of «aplicar a
 * vinculados» for customers, same shape as the products one
 * (src/product-links/apply/linked-change.types.ts): a change key is parsed by
 * exactly one CustomerChangeHandler, which knows how to read the key's value
 * in a branch snapshot, what the source must have, which permissions the
 * equivalent route needs in the target, and which writes put the source's
 * value there.
 */
import type {
  AppActions,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import type { LinkedCustomerSnapshot } from '../linked-read/linked-customer-fields';

/** A shipping address as read in a branch (never money, never sales). */
export interface LinkedAddress {
  id: string;
  street: string;
  exteriorNumber: string | null;
  interiorNumber: string | null;
  zipCode: string | null;
  neighborhood: string | null;
  municipality: string | null;
  city: string | null;
  state: string | null;
  visualReferences: string | null;
  carrierPhone: string | null;
  label: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** An ACTIVE pet as read in a branch; `birthDate` is `YYYY-MM-DD`. */
export interface LinkedPet {
  id: string;
  name: string;
  species: string;
  speciesOther: string | null;
  breed: string | null;
  size: string | null;
  birthDate: string | null;
  birthDatePrecision: string | null;
  allergies: string | null;
  notes: string | null;
}

/** The value of `addAddress:<id>` (an address without its branch id). */
export type AddressView = Omit<LinkedAddress, 'id'>;
/** The value of `addPet:<id>` (a pet without its branch id). */
export type PetView = Omit<LinkedPet, 'id'>;

/** What preview / apply read of a customer in one branch. */
export interface CustomerApplySnapshot {
  customer: LinkedCustomerSnapshot;
  /** Every shipping address (only loaded when an addAddress key needs it). */
  addresses: LinkedAddress[];
  /** ACTIVE pets (only loaded when an addPet key needs it). */
  pets: LinkedPet[];
}

/** Which extras a snapshot must carry for the requested keys. */
export interface SnapshotNeeds {
  addresses: boolean;
  pets: boolean;
}

export type CustomerChangeKind =
  | 'field'
  | 'addAddress'
  | 'addPet'
  | 'archiveCustomer'
  | 'restoreCustomer';

/** One parsed change key (fields are what its handler needs). */
export interface CustomerChange {
  key: string;
  kind: CustomerChangeKind;
  handler: CustomerChangeHandler;
  /** `field`: the §6.1 scalar key. */
  field?: string;
  /** `addAddress` / `addPet`: the SOURCE address / pet id. */
  sourceId?: string;
  /** Bound from the source before any target is read. */
  address?: AddressView;
  pet?: PetView;
}

export type ParsedCustomerChange = Omit<CustomerChange, 'handler'>;

/** What preview / CONFLICT show of a key in one branch. */
export type FieldView = { value: unknown } | { redacted: true };

export type CustomerPermission = readonly [AppActions, AppSubjects];

/** Writes of one target branch, through the normal customer / pet paths. */
export type CustomerWriteOp =
  /** PATCH /customers/:id (UpdateCustomerDto, merged across keys). */
  | { op: 'update'; dto: Record<string, string | null> }
  /** No PATCH field: written in the target transaction (as copies do). */
  | { op: 'paymentMethod'; value: string | null }
  /** POST /customers/:id/addresses (a new copy). */
  | { op: 'addAddress'; address: AddressView }
  /** POST /customers/:id/pets. */
  | { op: 'addPet'; pet: PetView }
  /** POST /customers/:id/archive. */
  | { op: 'archive'; actorId: string }
  /** POST /customers/:id/restore. */
  | { op: 'restore' };

export interface CustomerChangeHandler {
  readonly kind: CustomerChangeKind;
  /** The parsed key when it is this handler's, else null. */
  parse(key: string): ParsedCustomerChange | null;
  /** `phone`: redacted without `read:CustomerPhone` in that branch. */
  isPhone(change: CustomerChange): boolean;
  /** Which snapshot extras the key needs. */
  needs(change: CustomerChange): Partial<SnapshotNeeds>;
  /** The key's current value in a branch. */
  read(snapshot: CustomerApplySnapshot, change: CustomerChange): unknown;
  /** The value apply copies (default `read`): operations read the wanted state. */
  readSource?(snapshot: CustomerApplySnapshot, change: CustomerChange): unknown;
  /** Why the source cannot supply the key (→ 400), or null. */
  sourceProblem(
    snapshot: CustomerApplySnapshot,
    change: CustomerChange,
  ): string | null;
  /** What the key takes from the source (merged into the change). */
  bind?(
    snapshot: CustomerApplySnapshot,
    change: CustomerChange,
  ): Partial<ParsedCustomerChange>;
  /** Equality of two values of the key (sameAsSource / UNCHANGED). */
  same(change: CustomerChange, a: unknown, b: unknown): boolean;
  /** Permissions of the equivalent route(s), in the TARGET branch. */
  permissions(change: CustomerChange): readonly CustomerPermission[];
  /** The writes that put `value` (the source's) into the target. */
  write(
    change: CustomerChange,
    value: unknown,
    actorId: string,
  ): CustomerWriteOp[];
}
