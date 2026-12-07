/**
 * audit-decisions-r2 T9 / S14 — parity guard for the ops backfill
 * `scripts/ops/backfill-quotation-totals.cjs`.
 *
 * The script cannot import the TypeScript entity, so it re-implements
 * `Quotation.recomputeTotals()` over stored line values. This spec loads the
 * script with Node's native `require` and asserts its `computeTotals` returns
 * EXACTLY what the entity returns for the same persisted facts — hand-picked
 * edge cases plus deterministic generated rows (plain / per-unit discounted /
 * reward lines, ORDER promotions, clamping at 0, null discount columns). If
 * anyone changes the entity arithmetic, this fails until the script follows.
 */
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { Quotation } from '../domain/quotation.entity';
import type { QuotationItemProps } from '../domain/quotation-item.entity';

interface StoredLine {
  quantity: number;
  unitPriceCents: number;
  discountAmountCents: number | null;
  rewardKind: 'BUY_X_GET_Y' | 'ADVANCED' | 'CAPPED_DISCOUNT' | null;
}
interface StoredQuotation {
  items: StoredLine[];
  orderDiscountCents: number | null;
}
interface Totals {
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
}

const nativeRequire = createRequire(__filename);
const script = nativeRequire(
  path.resolve(__dirname, '../../../scripts/ops/backfill-quotation-totals.cjs'),
) as { computeTotals: (q: StoredQuotation) => Totals };

/** The entity, rebuilt from the same stored facts the repository maps. */
function entityTotals(q: StoredQuotation): Totals {
  const items: QuotationItemProps[] = q.items.map((line, index) => ({
    id: `item-${index}`,
    quotationId: 'q-parity',
    productId: `prod-${index}`,
    variantId: null,
    productName: `Product ${index}`,
    variantName: null,
    quantity: line.quantity,
    unitPriceCents: line.unitPriceCents,
    unitPriceCurrency: 'MXN',
    // The repository maps a NULL column to 0 exactly like this.
    discountAmountCents: line.discountAmountCents ?? 0,
    rewardKind: line.rewardKind,
  }));
  return Quotation.fromPersistence({
    id: 'q-parity',
    sellerUserId: 'seller',
    customerId: null,
    globalPriceListId: null,
    priceListExplicitlySet: false,
    status: 'SENT',
    expiresAt: null,
    cancelReason: null,
    manuallyEnded: false,
    items,
    vetoedPromotionIds: [],
    optedInManualPromotionIds: [],
    appliedOrderPromotion:
      q.orderDiscountCents === null
        ? null
        : {
            promotionId: 'promo-order',
            discountType: 'amount',
            discountValue: q.orderDiscountCents,
            discountAmountCents: q.orderDiscountCents,
            discountTitle: null,
          },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }).recomputeTotals();
}

/** Deterministic PRNG (mulberry32) — reproducible generated rows. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generated(count: number): StoredQuotation[] {
  const rand = prng(20261206);
  const int = (max: number) => Math.floor(rand() * (max + 1));
  const kinds: StoredLine['rewardKind'][] = [
    'BUY_X_GET_Y',
    'ADVANCED',
    'CAPPED_DISCOUNT',
  ];
  return Array.from({ length: count }, () => {
    const items = Array.from({ length: int(5) }, (): StoredLine => {
      const quantity = 1 + int(12);
      const unitPriceCents = int(250_000);
      const shape = int(3);
      if (shape === 0) {
        return {
          quantity,
          unitPriceCents,
          discountAmountCents: 0,
          rewardKind: null,
        };
      }
      if (shape === 1) {
        return {
          quantity,
          unitPriceCents,
          discountAmountCents: int(unitPriceCents),
          rewardKind: null,
        };
      }
      if (shape === 2) {
        return {
          quantity,
          unitPriceCents,
          discountAmountCents: Math.max(1, int(unitPriceCents * quantity)),
          rewardKind: kinds[int(2)],
        };
      }
      return {
        quantity,
        unitPriceCents,
        discountAmountCents: null,
        rewardKind: null,
      };
    });
    const order = int(2);
    return {
      items,
      // null, a modest discount, or one that may exceed the lines (clamp).
      orderDiscountCents:
        order === 0 ? null : order === 1 ? int(5_000) : int(2_000_000),
    };
  });
}

const EDGE_CASES: Array<[string, StoredQuotation]> = [
  ['no lines', { items: [], orderDiscountCents: null }],
  ['no lines with an ORDER promotion', { items: [], orderDiscountCents: 500 }],
  [
    'R2 C-202612-000011 shape (3 × 1450)',
    {
      items: [
        {
          quantity: 3,
          unitPriceCents: 1450,
          discountAmountCents: 0,
          rewardKind: null,
        },
      ],
      orderDiscountCents: null,
    },
  ],
  [
    'per-unit discount + reward + ORDER promotion',
    {
      items: [
        {
          quantity: 2,
          unitPriceCents: 4500,
          discountAmountCents: 500,
          rewardKind: null,
        },
        {
          quantity: 3,
          unitPriceCents: 1000,
          discountAmountCents: 1000,
          rewardKind: 'BUY_X_GET_Y',
        },
      ],
      orderDiscountCents: 500,
    },
  ],
  [
    'ORDER promotion larger than the lines (clamps at 0)',
    {
      items: [
        {
          quantity: 1,
          unitPriceCents: 300,
          discountAmountCents: 0,
          rewardKind: null,
        },
      ],
      orderDiscountCents: 900,
    },
  ],
  [
    'NULL discount column',
    {
      items: [
        {
          quantity: 2,
          unitPriceCents: 700,
          discountAmountCents: null,
          rewardKind: null,
        },
      ],
      orderDiscountCents: null,
    },
  ],
];

describe('backfill-quotation-totals.cjs computeTotals ≡ Quotation.recomputeTotals (T9 / S14)', () => {
  it.each(EDGE_CASES)('%s', (_name, q) => {
    expect(script.computeTotals(q)).toEqual(entityTotals(q));
  });

  it('agrees on 2 000 generated stored quotations', () => {
    const mismatches = generated(2_000)
      .map((q) => ({
        q,
        script: script.computeTotals(q),
        entity: entityTotals(q),
      }))
      .filter((r) => JSON.stringify(r.script) !== JSON.stringify(r.entity));
    expect(mismatches).toEqual([]);
  });
});
