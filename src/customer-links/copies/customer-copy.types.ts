/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §4.1) — shapes of
 * POST /customer-links/copies («Copiar a»).
 */

/** What a copy carries (doc 76 §4.1); every group optional. */
export interface CopyInclude {
  /** firstName, lastName, phone, email. */
  data: boolean;
  /** businessName, rfc, fiscalRegime, fiscalZipCode, billing address. */
  fiscal: boolean;
  /** globalPriceListId, preferredPaymentMethod. */
  commercial: boolean;
  /** comments. */
  notes: boolean;
  /** delivery addresses (new copies). */
  addresses: boolean;
  /** active pets (new copies). */
  pets: boolean;
}

/** Default: everything except the commercial group (doc 76 §4.1). */
export const DEFAULT_INCLUDE: Readonly<CopyInclude> = Object.freeze({
  data: true,
  fiscal: true,
  commercial: false,
  notes: true,
  addresses: true,
  pets: true,
});

export const ON_DUPLICATE = ['ASK', 'LINK', 'CREATE'] as const;
export type OnDuplicate = (typeof ON_DUPLICATE)[number];

export interface CustomerCopyTarget {
  tenantId: string;
  include?: Partial<CopyInclude>;
  onDuplicate?: OnDuplicate;
}

export interface CustomerCopyItem {
  sourceCustomerId: string;
  targets: CustomerCopyTarget[];
}

export type MatchedBy = 'PHONE' | 'EMAIL';

export interface DuplicateCandidateView {
  /** Only with `read:Customer` in that branch. */
  customerId: string | null;
  customerName: string;
  matchedBy: MatchedBy[];
}

export type CopySkipReason =
  | 'NOT_A_MEMBER'
  | 'TENANT_INACTIVE'
  | 'NO_PERMISSION'
  | 'ALREADY_LINKED'
  | 'POSSIBLE_DUPLICATE'
  | 'AMBIGUOUS_DUPLICATE'
  | 'VALIDATION';

export type CustomerCopyResult =
  | { tenantId: string; status: 'CREATED'; customerId: string }
  | { tenantId: string; status: 'LINKED'; customerId: string | null }
  | {
      tenantId: string;
      status: 'SKIPPED';
      reason: CopySkipReason;
      /** ALREADY_LINKED: the branch's customer (null without read there). */
      customerId?: string | null;
      /** POSSIBLE_DUPLICATE. */
      candidates?: DuplicateCandidateView[];
      /** VALIDATION. */
      code?: string;
      message?: string;
    }
  | { tenantId: string; status: 'FAILED'; reason: 'UNEXPECTED' };

export interface CustomerCopyOutcome {
  /** Only a real group (≥ 2 members); null otherwise. */
  groupId: string | null;
  results: CustomerCopyResult[];
}

export interface CustomerCopyItemResult extends CustomerCopyOutcome {
  sourceCustomerId: string;
  error?: 'NOT_FOUND';
}

export interface SourceAddress {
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

export interface SourcePet {
  id: string;
  name: string;
  species: 'DOG' | 'CAT' | 'OTHER';
  speciesOther: string | null;
  breed: string | null;
  size: 'SMALL' | 'MEDIUM' | 'LARGE' | 'GIANT' | null;
  /** `YYYY-MM-DD` or null. */
  birthDate: string | null;
  birthDatePrecision: 'EXACT' | 'MONTH' | 'YEAR' | null;
  allergies: string | null;
  notes: string | null;
}

/**
 * The source customer as read for a copy. Credit, store credit, isTrusted
 * and archive state are deliberately NOT part of it (doc 76 §1, S8): what
 * is never read can never be copied.
 */
export interface SourceCustomer {
  tenantId: string;
  id: string;
  firstName: string;
  lastName: string | null;
  phoneCountryCode: string | null;
  phone: string | null;
  email: string | null;
  comments: string | null;
  globalPriceListId: string | null;
  preferredPaymentMethod: string | null;
  businessName: string | null;
  fiscalZipCode: string | null;
  rfc: string | null;
  fiscalRegime: string | null;
  billingStreet: string | null;
  billingExteriorNumber: string | null;
  billingInteriorNumber: string | null;
  billingZipCode: string | null;
  billingNeighborhood: string | null;
  billingMunicipality: string | null;
  billingCity: string | null;
  billingState: string | null;
  addresses: SourceAddress[];
  /** ACTIVE pets only. */
  pets: SourcePet[];
}

export interface CustomerGroup {
  groupId: string;
  members: Array<{ tenantId: string; customerId: string }>;
}

/** A customer of the target that matches the source by phone or email. */
export interface DuplicateCandidate {
  customerId: string;
  customerName: string;
  matchedBy: MatchedBy[];
  /** Its link group, when it has one. */
  groupId: string | null;
}
