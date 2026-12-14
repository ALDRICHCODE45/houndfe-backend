/**
 * move-sale / T1 — in-memory fakes of SaleMoveReader and BranchAuthority for
 * the eligibility / preview unit specs (no database).
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../../auth/authorization/domain/permission';
import type { BranchAuthority } from '../../../product-links/branch-authority';
import type { SaleMoveFacts } from '../../domain/move-blockers';
import type {
  CatalogMethod,
  MoveCustomerCandidate,
} from '../../domain/move-preview';
import type {
  TargetProductItem,
  TargetSearchQuery,
} from '../../domain/move-target-search';
import type { MoveCustomerCandidates } from '../../infrastructure/move-customer-candidates';
import type {
  LineCandidate,
  LineLink,
  MoveSale,
  OriginTill,
  SaleMoveReader,
  WritableTill,
} from '../../infrastructure/sale-move.reader';

export const ORIGIN = 'centro';
export const NORTE = 'norte';
export const SUR = 'sur';
export const USER = 'user-1';

export function ability(...rules: [string, string][]): AppAbility {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [action, subject] of rules) can(action as never, subject as never);
  return build();
}

export function moveSale(over: Partial<MoveSale> = {}): MoveSale {
  return {
    id: 'sale-1',
    tenantId: ORIGIN,
    status: 'CONFIRMED',
    updatedAt: new Date('2026-12-14T17:00:00.000Z'),
    folio: 'A-202612-000010',
    subtotalCents: 70000,
    discountCents: 0,
    totalCents: 70000,
    paidCents: 70000,
    debtCents: 0,
    changeDueCents: 0,
    paymentStatus: 'PAID',
    confirmedAt: new Date('2026-12-14T16:00:00.000Z'),
    customerId: null,
    fulfillmentMode: null,
    deliveryMethod: null,
    deliveryStatus: 'DELIVERED',
    stockMode: 'AT_SALE',
    paymentIntent: null,
    shippingApprovalId: null,
    shippingChargeCents: 0,
    items: [
      {
        id: 'line-1',
        productId: 'p-croq',
        variantId: null,
        productName: 'Croquetas 2kg',
        variantName: null,
        quantity: 2,
        unitPriceCents: 25000,
        discountAmountCents: null,
        prePriceCentsBeforeDiscount: null,
        promotionId: null,
        quantityScale: 1,
        presentationId: null,
        product: {
          sku: 'CRO-2',
          barcode: '7501000000001',
          useLotsAndExpirations: false,
          soldInBulk: false,
        },
        variant: null,
      },
      {
        id: 'line-2',
        productId: 'p-collar',
        variantId: 'v-collar-m',
        productName: 'Collar',
        variantName: 'M',
        quantity: 1,
        unitPriceCents: 20000,
        discountAmountCents: null,
        prePriceCentsBeforeDiscount: null,
        promotionId: null,
        quantityScale: 1,
        presentationId: null,
        product: {
          sku: null,
          barcode: null,
          useLotsAndExpirations: false,
          soldInBulk: false,
        },
        variant: { sku: 'COL-M', barcode: null },
      },
    ],
    payments: [
      {
        id: 'pay-card',
        method: 'CARD_DEBIT',
        amountCents: 50000,
        metadataJson: {
          catalog: { paymentMethodId: 'm-origin-evo', name: 'Terminal EVO' },
        },
        collectionId: null,
      },
      {
        id: 'pay-cash',
        method: 'CASH',
        amountCents: 20000,
        metadataJson: null,
        collectionId: null,
      },
    ],
    customer: null,
    ...over,
  } as MoveSale;
}

export const cleanFacts = (
  sale: MoveSale,
): Omit<SaleMoveFacts, 'canMoveInOrigin'> => ({
  status: sale.status,
  alreadyMoved: false,
  invoiced: false,
  refundCount: 0,
  debtCents: sale.debtCents,
  paymentStatus: sale.paymentStatus,
  laterPaymentCount: 0,
  storeCreditPaymentCount: 0,
  fulfillment: {
    fulfillmentMode: null,
    deliveryMethod: null,
    deliveryStatus: 'DELIVERED',
    stockMode: 'AT_SALE',
    paymentIntent: null,
    shippingApprovalId: null,
    shippingChargeCents: 0,
    shipmentCount: 0,
    routeStopCount: 0,
    driverCustodyCount: 0,
  },
  hasLots: false,
  hasBulk: false,
  backorderCount: 0,
  pendingReceiptCount: 0,
  pendingCancellationRequestCount: 0,
});

export interface FakeWorld {
  sale: MoveSale | null;
  facts?: Partial<Omit<SaleMoveFacts, 'canMoveInOrigin'>>;
  names: Record<string, string>;
  /** tenantId → active flag; missing = not a member. */
  memberships: Record<string, boolean>;
  /** tenantId → granted rules. */
  grants: Record<string, [string, string][]>;
  tills: Record<string, WritableTill[]>;
  originTill?: OriginTill | null;
  lineLinks?: Map<string, LineLink>;
  candidates?: Record<string, LineCandidate[]>;
  linkedCustomer?: { customerId: string; groupId: string } | null;
  catalog?: CatalogMethod[];
  folioLastNumber?: number | null;
  /** Duplicate-check candidates per target tenant. */
  customerCandidates?: Record<string, MoveCustomerCandidate[]>;
  /** L14 — target-products search rows per target tenant (in order). */
  targetProducts?: Record<string, TargetProductItem[]>;
  /** T4 (L23) — per-branch closed-till correction limit; missing = 30. */
  closedTillMaxDays?: Record<string, number | null>;
}

export function fakeReader(world: FakeWorld) {
  const calls: string[] = [];
  const reader = {
    calls,
    loadSale: (tenantId: string, saleId: string) => {
      calls.push(`loadSale:${tenantId}:${saleId}`);
      return Promise.resolve(
        world.sale &&
          world.sale.tenantId === tenantId &&
          world.sale.id === saleId
          ? world.sale
          : null,
      );
    },
    saleFacts: (sale: MoveSale) =>
      Promise.resolve({ ...cleanFacts(sale), ...(world.facts ?? {}) }),
    tenantName: (tenantId: string) =>
      Promise.resolve(world.names[tenantId] ?? null),
    writableTills: (tenantId: string, actorId: string) => {
      calls.push(`writableTills:${tenantId}:${actorId}`);
      return Promise.resolve(world.tills[tenantId] ?? []);
    },
    originTill: () => Promise.resolve(world.originTill ?? null),
    closedTillCorrectionMaxDays: (tenantId: string) => {
      calls.push(`closedTillMaxDays:${tenantId}`);
      const limits = world.closedTillMaxDays ?? {};
      return Promise.resolve(tenantId in limits ? limits[tenantId] : 30);
    },
    lineLinks: (_sale: MoveSale, targetTenantId: string) => {
      calls.push(`lineLinks:${targetTenantId}`);
      return Promise.resolve(world.lineLinks ?? new Map<string, LineLink>());
    },
    lineCandidates: (item: { id: string }, targetTenantId: string) => {
      calls.push(`lineCandidates:${item.id}:${targetTenantId}`);
      return Promise.resolve(world.candidates?.[item.id] ?? []);
    },
    linkedCustomer: (origin: string, customerId: string, target: string) => {
      calls.push(`linkedCustomer:${origin}:${customerId}:${target}`);
      return Promise.resolve(world.linkedCustomer ?? null);
    },
    activeCatalog: (tenantId: string) => {
      calls.push(`activeCatalog:${tenantId}`);
      return Promise.resolve(world.catalog ?? []);
    },
    folioLastNumber: (tenantId: string, period: string) => {
      calls.push(`folio:${tenantId}:${period}`);
      return Promise.resolve(world.folioLastNumber ?? null);
    },
    // L14 — the reader returns up to limit + 1 rows after the cursor.
    targetProducts: (tenantId: string, query: TargetSearchQuery) => {
      calls.push(
        `targetProducts:${tenantId}:${query.folded}:${query.limit}:${query.after?.rowId ?? ''}`,
      );
      const rows = world.targetProducts?.[tenantId] ?? [];
      const start = query.after
        ? rows.findIndex(
            (r) => (r.variantId ?? r.productId) === query.after!.rowId,
          ) + 1
        : 0;
      return Promise.resolve(rows.slice(start, start + query.limit + 1));
    },
  };
  return reader as typeof reader & SaleMoveReader;
}

export function fakeAuthority(world: FakeWorld): BranchAuthority {
  const member = (tenantId: string) => tenantId in world.memberships;
  const abilityOf = (tenantId: string) =>
    member(tenantId) ? ability(...(world.grants[tenantId] ?? [])) : ability();
  return {
    memberBranches: () =>
      Promise.resolve(
        Object.entries(world.memberships)
          .filter(([, active]) => active)
          .map(([tenantId]) => ({ tenantId, name: world.names[tenantId] }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      ),
    abilityIn: (_userId: string, tenantId: string) =>
      Promise.resolve(abilityOf(tenantId)),
    accessIn: (_userId: string, tenantId: string) =>
      Promise.resolve(
        !member(tenantId)
          ? { kind: 'NOT_A_MEMBER' as const }
          : !world.memberships[tenantId]
            ? { kind: 'TENANT_INACTIVE' as const }
            : { kind: 'OK' as const, ability: abilityOf(tenantId) },
      ),
  } as unknown as BranchAuthority;
}

export const TILL_NORTE: WritableTill = {
  cashSessionId: 'cs-norte',
  registerName: 'Caja 1',
  openedBy: 'Ana',
  openedAt: new Date('2026-12-14T15:00:00.000Z'),
};

/** Centro (origin) + Norte (move ok, my till) + Sur (move ok, no till). */
export function world(over: Partial<FakeWorld> = {}): FakeWorld {
  return {
    sale: moveSale(),
    names: { [ORIGIN]: 'Centro', [NORTE]: 'Norte', [SUR]: 'Sur' },
    memberships: { [ORIGIN]: true, [NORTE]: true, [SUR]: true },
    grants: {
      [ORIGIN]: [
        ['read', 'Sale'],
        ['move', 'Sale'],
      ],
      // T2 (verify L1) — products and the payment catalog are shown only
      // with read:Product / read:Sale there.
      [NORTE]: [
        ['move', 'Sale'],
        ['read', 'Sale'],
        ['read', 'Product'],
      ],
      [SUR]: [['move', 'Sale']],
    },
    tills: { [NORTE]: [TILL_NORTE] },
    ...over,
  };
}

export function fakeCustomerCandidates(world: FakeWorld) {
  const calls: string[] = [];
  const port = {
    calls,
    find: (
      userId: string,
      originTenantId: string,
      customer: { id: string },
      targetTenantId: string,
    ) => {
      calls.push(
        `candidates:${userId}:${originTenantId}:${customer.id}:${targetTenantId}`,
      );
      return Promise.resolve(world.customerCandidates?.[targetTenantId] ?? []);
    },
  };
  return port as typeof port & MoveCustomerCandidates;
}
