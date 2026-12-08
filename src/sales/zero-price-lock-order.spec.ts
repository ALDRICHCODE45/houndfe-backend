/* eslint-disable @typescript-eslint/require-await -- test doubles are async-shaped */
/**
 * zero-price-lines / verify L1 — giftItem, removeGift and updateItemQuantity
 * follow the single draft lock order the read reprice and addItem use:
 * open the transaction, take the `sales` row lock (FOR UPDATE), re-read the
 * draft UNDER the lock, then write. Without it a concurrent edit that read
 * the draft before the gift could save its stale copy and drop the gift
 * (leaving an orphan GIFT audit row).
 */
import { Sale } from './domain/sale.entity';
import type { SaleItemProps } from './domain/sale-item.entity';
import type { ISaleRepository } from './domain/sale.repository';
import { SalesService } from './sales.service';

const CASHIER = 'cashier-1';
const MANAGER = 'manager-1';

function draftWith(lines: Array<Partial<SaleItemProps>>): Sale {
  const sale = Sale.create({ id: 'sale-1', userId: CASHIER });
  lines.forEach((line, index) =>
    sale.addItem({
      id: `item-${index + 1}`,
      saleId: 'sale-1',
      productId: `product-${index + 1}`,
      variantId: null,
      productName: `Producto ${index + 1}`,
      variantName: null,
      quantity: 2,
      unitPriceCents: 1_000,
      unitPriceCurrency: 'MXN',
      priceSource: 'price_list',
      ...line,
    }),
  );
  return sale;
}

function harness(loaded: Sale, fresh: Sale) {
  const order: string[] = [];
  const auditCreate = jest.fn(async () => {
    order.push('audit');
    return {};
  });
  const client = {
    user: {
      findMany: jest.fn(async () => [
        { id: MANAGER, name: 'Gerente', email: 'gerente@example.test' },
      ]),
    },
    saleManualPriceAudit: { create: auditCreate, createMany: auditCreate },
  };
  // A read before the row lock sees `loaded`; a read under it sees `fresh`.
  let locked = false;
  const saleRepo = {
    findById: jest.fn(async (id: string) => {
      void id;
      order.push('read');
      return locked ? fresh : loaded;
    }),
    runInTransaction: jest.fn(async (work: () => Promise<unknown>) => {
      order.push('begin');
      return work();
    }),
    lockSaleForUpdate: jest.fn(async () => {
      locked = true;
      order.push('lock');
    }),
    save: jest.fn(async (sale: Sale) => {
      order.push('save');
      return sale;
    }),
    saveDraftItems: jest.fn(async (sale: Sale) => {
      order.push('save');
      return sale;
    }),
  } as unknown as jest.Mocked<ISaleRepository>;
  const tenantPrisma = {
    getTenantId: () => 'tenant-1',
    getClient: () => client,
    runInTransaction: async (work: () => Promise<unknown>) => work(),
  };
  const products = {
    checkStockAvailability: jest.fn(async () => ({
      available: true,
      currentStock: 100,
    })),
  };
  const managerApproval = {
    thresholdPercent: jest.fn(async () => null),
    verify: jest.fn(async () => {
      order.push('pin');
    }),
  };
  const service = new SalesService(
    saleRepo,
    products as never,
    { emit: jest.fn() } as never,
    { publish: jest.fn() } as never,
    tenantPrisma as never,
    { findActiveBySale: jest.fn() },
    { evaluate: jest.fn() } as never,
    {} as never,
    {} as never,
    undefined,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    managerApproval as never,
  );
  // The recompute is covered elsewhere; here only the lock order matters.
  jest
    .spyOn(
      service as unknown as {
        recomputePricingAndPromotions: () => Promise<unknown>;
      },
      'recomputePricingAndPromotions',
    )
    .mockResolvedValue({
      promotionCapacityDemands: [],
      capacityExcludedPromotionIds: [],
    });
  return { service, saleRepo, order, auditCreate };
}

describe('zero-price-lines L1 — draft line routes take the sales row lock first', () => {
  it('giftItem: begin → lock → read under the lock → PIN → save → GIFT audit, on the re-read draft', async () => {
    const loaded = draftWith([{}]);
    const fresh = draftWith([{}]);
    const { service, saleRepo, order } = harness(loaded, fresh);

    await service.giftItem(
      'sale-1',
      'item-1',
      { approval: { approverUserId: MANAGER, pin: '2468' } },
      CASHIER,
    );

    expect(order).toEqual(['begin', 'lock', 'read', 'pin', 'save', 'audit']);
    expect(saleRepo.lockSaleForUpdate).toHaveBeenCalledWith('sale-1');
    expect(saleRepo.save).toHaveBeenCalledWith(fresh);
    expect(fresh.items[0].isGift()).toBe(true);
  });

  it('removeGift: begin → lock → read under the lock → save, on the re-read draft', async () => {
    const gifted = () => {
      const sale = draftWith([{}]);
      sale.items[0].applyGift({
        approverUserId: MANAGER,
        approverName: 'Gerente',
        reason: null,
      });
      return sale;
    };
    const loaded = gifted();
    const fresh = gifted();
    const { service, saleRepo, order } = harness(loaded, fresh);

    await service.removeGift('sale-1', 'item-1', CASHIER);

    expect(order).toEqual(['begin', 'lock', 'read', 'save']);
    expect(saleRepo.save).toHaveBeenCalledWith(fresh);
    expect(fresh.items[0].isGift()).toBe(false);
  });

  it('updateItemQuantity: begin → lock → read under the lock → save, keeping a concurrent gift on another line', async () => {
    // Read before the lock: no gift yet. Under the lock: line 1 was gifted
    // meanwhile. The quantity change of line 2 must keep that gift.
    const loaded = draftWith([{}, {}]);
    const fresh = draftWith([{}, {}]);
    fresh.items[0].applyGift({
      approverUserId: MANAGER,
      approverName: 'Gerente',
      reason: null,
    });
    const { service, saleRepo, order } = harness(loaded, fresh);

    await service.updateItemQuantity('sale-1', CASHIER, 'item-2', {
      quantity: 1,
    });

    expect(order).toEqual(['begin', 'lock', 'read', 'save']);
    expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(fresh);
    expect(fresh.items[0].isGift()).toBe(true);
    expect(fresh.items[1].quantity).toBe(1);
  });
});
