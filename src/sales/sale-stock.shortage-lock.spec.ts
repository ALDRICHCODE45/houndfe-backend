/**
 * reserved-stock / T3 (S7) — the delivery of a shortage sale re-reserves the
 * missing units (shortage products S) and then converts what the sale holds
 * (held products H). Both write paths lock stock, so H ∪ S must be locked in
 * ONE ascending pass (products → lots → variants) before either runs;
 * otherwise a held product with a lower id than a shortage product is locked
 * after it (lock-order inversion, deadlock risk).
 */
import type { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import type { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { IStockAlertStateRepository } from '../stock-alerts/domain/stock-alert-state.repository';
import { SaleStockService } from './sale-stock.service';

const P_LOW = '40000000-0000-4000-8000-000000000001';
const P_MID = '40000000-0000-4000-8000-000000000002';
const P_HIGH = '40000000-0000-4000-8000-000000000003';

function makeService(options: {
  held: string[];
  shortage: Array<{
    productId: string;
    variantId: string | null;
    quantity: number;
  }>;
}) {
  const calls: string[] = [];
  const journal = {
    saleHeldProductIds: jest.fn(() => {
      calls.push('saleHeldProductIds');
      return Promise.resolve(options.held);
    }),
    lockStock: jest.fn(() => {
      calls.push('lockStock');
      return Promise.resolve();
    }),
    charge: jest.fn(() => {
      calls.push('charge');
      return Promise.resolve([]);
    }),
    convertSaleReservation: jest.fn(() => {
      calls.push('convertSaleReservation');
      return Promise.resolve([]);
    }),
  };
  const tenantPrisma = {
    getClient: () => ({
      saleStockShortage: {
        findMany: jest.fn().mockResolvedValue(options.shortage),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    }),
    getTenantId: () => 'tenant-1',
  };
  const service = new SaleStockService(
    journal as unknown as StockJournalWriter,
    tenantPrisma as unknown as TenantPrismaService,
    { publish: jest.fn() } as unknown as OutboxWriterService,
    {} as IStockAlertStateRepository,
  );
  return { service, journal, calls };
}

describe('SaleStockService — shortage delivery lock order (S7)', () => {
  it('locks held ∪ shortage products in one ascending lockStock call before re-reserving and converting', async () => {
    const { service, journal, calls } = makeService({
      held: [P_MID, P_LOW],
      shortage: [
        { productId: P_HIGH, variantId: null, quantity: 2 },
        { productId: P_MID, variantId: null, quantity: 1 },
      ],
    });

    await service.convertReservation({
      saleId: 'sale-1',
      actor: { kind: 'system' },
    });

    expect(journal.lockStock).toHaveBeenCalledTimes(1);
    expect(journal.lockStock).toHaveBeenCalledWith([P_LOW, P_MID, P_HIGH]);
    expect(calls.indexOf('lockStock')).toBeLessThan(calls.indexOf('charge'));
    expect(calls.indexOf('charge')).toBeLessThan(
      calls.indexOf('convertSaleReservation'),
    );
  });

  it('a standalone re-reserve (staff resolve) takes the same combined lock first', async () => {
    const { service, journal, calls } = makeService({
      held: [P_LOW],
      shortage: [{ productId: P_HIGH, variantId: null, quantity: 2 }],
    });

    await service.reReserveShortage({
      saleId: 'sale-1',
      actor: { kind: 'system' },
    });

    expect(journal.lockStock).toHaveBeenCalledTimes(1);
    expect(journal.lockStock).toHaveBeenCalledWith([P_LOW, P_HIGH]);
    expect(calls.indexOf('lockStock')).toBeLessThan(calls.indexOf('charge'));
  });

  it('takes no extra lock when the sale has no shortage', async () => {
    const { service, journal } = makeService({ held: [P_LOW], shortage: [] });

    await service.convertReservation({
      saleId: 'sale-1',
      actor: { kind: 'system' },
    });

    expect(journal.lockStock).not.toHaveBeenCalled();
    expect(journal.saleHeldProductIds).not.toHaveBeenCalled();
    expect(journal.convertSaleReservation).toHaveBeenCalledTimes(1);
  });
});
