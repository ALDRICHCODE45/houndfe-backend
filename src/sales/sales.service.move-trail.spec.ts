/**
 * move-sale / T4 (doc 79 §7) — GET /sales/:id carries `movedTo` / `movedFrom`
 * (null when the sale never moved). The trail is read for THIS branch (the
 * session tenant) and the viewer is the caller (explicit, else the request
 * user in CLS; none → saleId hidden by the reader).
 */
import { CLS_REQ, type ClsService } from 'nestjs-cls';
import { SalesService } from './sales.service';
import type {
  SaleMoveTrail,
  SaleMoveTrailReader,
} from './infrastructure/sale-move-trail.reader';

const SALE_ID = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';

const saleRow = (status = 'MOVED') => ({
  id: SALE_ID,
  folio: 'A-202612-000010',
  status,
  channel: 'POS',
  register: 'Principal',
  confirmedAt: new Date('2026-12-10T17:00:00.000Z'),
  createdAt: new Date('2026-12-10T16:00:00.000Z'),
  dueDate: null,
  subtotalCents: 2000,
  discountCents: 0,
  totalCents: 2000,
  paidCents: 2000,
  debtCents: 0,
  changeDueCents: 0,
  paymentStatus: 'PAID',
  deliveryStatus: 'DELIVERED',
  customer: null,
  cashier: { id: 'u1', name: 'Caja 1' },
  seller: null,
  items: [],
  payments: [],
});

const TRAIL: SaleMoveTrail = {
  movedTo: {
    tenantId: 'norte',
    branchName: 'Norte',
    saleId: 'sale-norte',
    folio: 'A-202612-000045',
    by: { userId: 'u-ana', name: 'Ana' },
    at: '2026-12-14T16:16:00.000Z',
    reason: 'Se registró en Centro por error',
  },
  movedFrom: null,
};

function build(opts: {
  trail?: Pick<SaleMoveTrailReader, 'read'>;
  cls?: Pick<ClsService, 'get'>;
}) {
  const args: unknown[] = [
    { findOneWithRelations: jest.fn().mockResolvedValue(saleRow()) },
    {},
    { emit: jest.fn() },
    { publish: jest.fn() },
    {
      getTenantId: () => 'centro',
      getClient: () => ({
        globalPriceList: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    },
    { findActiveBySale: jest.fn().mockResolvedValue([]) },
    { evaluate: jest.fn() },
    { resolveActive: jest.fn(), listActive: jest.fn() },
    {},
    undefined, // cashLedger
    undefined, // saleStock
    undefined, // config
    undefined, // clock
    undefined, // orderChargeGuard
    undefined, // saleCancelShipmentGuard
    undefined, // managerApproval
    opts.cls, // cls
    undefined, // saleCredit
    undefined, // sharedStoreCredit
    opts.trail, // moveTrail
  ];
  return new (SalesService as unknown as new (...a: unknown[]) => SalesService)(
    ...args,
  );
}

describe('SalesService.getSaleDetail — movedTo / movedFrom (move-sale T4)', () => {
  it('carries the trail read for the session branch and the explicit viewer', async () => {
    const read = jest.fn().mockResolvedValue(TRAIL);
    const service = build({ trail: { read } });
    const detail = await service.getSaleDetail(SALE_ID, null, {
      userId: 'u-ana',
    });
    expect(detail.status).toBe('MOVED');
    expect(detail.movedTo).toEqual(TRAIL.movedTo);
    expect(detail.movedFrom).toBeNull();
    expect(read).toHaveBeenCalledWith('centro', SALE_ID, 'u-ana');
  });

  it('without an explicit viewer, the request user (CLS) is the viewer', async () => {
    const read = jest.fn().mockResolvedValue(TRAIL);
    const cls = {
      get: ((key: unknown) =>
        key === CLS_REQ
          ? { user: { userId: 'u-cls' } }
          : undefined) as unknown as ClsService['get'],
    };
    const service = build({ trail: { read }, cls });
    await service.getSaleDetail(SALE_ID);
    expect(read).toHaveBeenCalledWith('centro', SALE_ID, 'u-cls');
  });

  it('no viewer at all → null viewer (the reader hides the other sale id)', async () => {
    const read = jest.fn().mockResolvedValue(TRAIL);
    const service = build({ trail: { read } });
    await service.getSaleDetail(SALE_ID);
    expect(read).toHaveBeenCalledWith('centro', SALE_ID, null);
  });

  it('T4b — the timeline carries SALE_MOVED_OUT / SALE_MOVED_IN from the same trail (no other read)', async () => {
    const chain: SaleMoveTrail = {
      movedTo: TRAIL.movedTo,
      movedFrom: {
        tenantId: 'sur',
        branchName: 'Sur',
        saleId: null,
        folio: 'A-202612-000003',
        by: { userId: 'u-luis', name: 'Luis' },
        at: '2026-12-12T09:00:00.000Z',
        reason: 'Era de Centro',
      },
    };
    const read = jest.fn().mockResolvedValue(chain);
    const service = build({ trail: { read } });
    const detail = await service.getSaleDetail(SALE_ID, null, {
      userId: 'u-ana',
    });
    expect(read).toHaveBeenCalledTimes(1);
    const moves = detail.timeline.filter(
      (e) => e.type === 'SALE_MOVED_IN' || e.type === 'SALE_MOVED_OUT',
    );
    expect(moves).toEqual([
      {
        type: 'SALE_MOVED_IN',
        at: '2026-12-12T09:00:00.000Z',
        by: { userId: 'u-luis', name: 'Luis' },
        reason: 'Era de Centro',
        from: {
          tenantId: 'sur',
          branchName: 'Sur',
          folio: 'A-202612-000003',
          saleId: null,
        },
      },
      {
        type: 'SALE_MOVED_OUT',
        at: '2026-12-14T16:16:00.000Z',
        by: { userId: 'u-ana', name: 'Ana' },
        reason: 'Se registró en Centro por error',
        to: {
          tenantId: 'norte',
          branchName: 'Norte',
          folio: 'A-202612-000045',
          saleId: 'sale-norte',
        },
      },
    ]);
  });

  it('no trail reader → no move events in the timeline', async () => {
    const service = build({});
    const detail = await service.getSaleDetail(SALE_ID);
    expect(detail.timeline.some((e) => e.type.startsWith('SALE_MOVED'))).toBe(
      false,
    );
  });

  it('both keys are null when no trail reader is wired (stable keys)', async () => {
    const service = build({});
    const detail = await service.getSaleDetail(SALE_ID);
    expect(detail).toEqual(
      expect.objectContaining({ movedTo: null, movedFrom: null }),
    );
  });
});
