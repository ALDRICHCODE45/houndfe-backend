/**
 * audit-decisions-r2 / T1 (S1) — `read:SaleComment` is the real gate of the
 * sale comments. They only leave the backend as `COMMENT` events of the
 * sale detail `timeline` (`SalesService.getSaleDetail`), so that is where
 * the permission is checked:
 *   - caller WITH read:SaleComment → COMMENT events, as before;
 *   - caller WITHOUT it → the same response with NO COMMENT events (the
 *     `timeline` stays an array; the comments are not even queried);
 *   - no explicit caller (mutation responses such as PATCH due-date) → the
 *     ability the PermissionsGuard attached to the current request (CLS);
 *     no request at all → no comments (fail closed).
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ClsService, CLS_REQ } from 'nestjs-cls';
import { SalesService } from './sales.service';
import type { AppAbility } from '../auth/authorization/domain/permission';
import {
  CASHIER_DEFAULT_GRANTS,
  MANAGER_DEFAULT_GRANTS,
  SELLER_DEFAULT_GRANTS,
  type RoleGrant,
} from '../auth/authorization/domain/default-roles';

const SALE_ID = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';

const abilityOf = (grants: readonly RoleGrant[]): AppAbility => {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const { action, subject } of grants) can(action, subject);
  return build();
};

const saleRow = () => ({
  id: SALE_ID,
  folio: 'V-0042',
  status: 'CONFIRMED',
  channel: 'POS',
  register: 'Principal',
  confirmedAt: new Date('2026-05-08T11:00:00.000Z'),
  createdAt: new Date('2026-05-08T10:00:00.000Z'),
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

function build(cls?: Pick<ClsService, 'get'>) {
  const saleRepo = {
    findOneWithRelations: jest.fn().mockResolvedValue(saleRow()),
  };
  const comments = {
    findActiveBySale: jest.fn().mockResolvedValue([
      {
        id: 'comment-1',
        saleId: SALE_ID,
        body: 'Entregar por la puerta lateral',
        createdAt: new Date('2026-05-08T10:40:00.000Z'),
        author: { id: 'u2', name: 'Supervisor' },
      },
    ]),
  };
  const args: unknown[] = [
    saleRepo,
    {},
    { emit: jest.fn() },
    { publish: jest.fn() },
    {
      getTenantId: () => 'tenant-1',
      getClient: () => ({
        globalPriceList: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    },
    comments,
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
    cls,
  ];
  const service = new (SalesService as unknown as new (
    ...a: unknown[]
  ) => SalesService)(...args);
  return { service, comments };
}

const commentEvents = (detail: { timeline: Array<{ type: string }> }) =>
  detail.timeline.filter((event) => event.type === 'COMMENT');

const clsWithRequest = (ability?: AppAbility): Pick<ClsService, 'get'> => ({
  get: ((key: unknown) =>
    key === CLS_REQ ? { ability } : undefined) as unknown as ClsService['get'],
});

describe('SalesService.getSaleDetail — read:SaleComment gates the comments (S1)', () => {
  it('a caller without read:SaleComment gets no COMMENT events (comments not queried)', async () => {
    const { service, comments } = build();
    const detail = await service.getSaleDetail(
      SALE_ID,
      abilityOf([{ subject: 'Sale', action: 'read' }]),
    );
    expect(commentEvents(detail)).toEqual([]);
    expect(Array.isArray(detail.timeline)).toBe(true);
    expect(detail.timeline.map((e) => e.type)).toContain('SALE_REGISTERED');
    expect(comments.findActiveBySale).not.toHaveBeenCalled();
  });

  it.each([
    ['Manager', MANAGER_DEFAULT_GRANTS],
    ['Cashier', CASHIER_DEFAULT_GRANTS],
    ['Vendedor', SELLER_DEFAULT_GRANTS],
  ])(
    'the factory %s keeps seeing the comments (previous behavior)',
    async (_name, grants) => {
      const { service } = build();
      const detail = await service.getSaleDetail(SALE_ID, abilityOf(grants));
      expect(commentEvents(detail)).toEqual([
        expect.objectContaining({
          type: 'COMMENT',
          commentId: 'comment-1',
          body: 'Entregar por la puerta lateral',
        }),
      ]);
    },
  );

  it('without an explicit caller, the request ability decides: a holder sees the comments', async () => {
    const { service } = build(
      clsWithRequest(abilityOf([{ subject: 'SaleComment', action: 'read' }])),
    );
    const detail = await service.getSaleDetail(SALE_ID);
    expect(commentEvents(detail)).toHaveLength(1);
  });

  it('without an explicit caller, the request ability decides: a non-holder gets none', async () => {
    const { service } = build(
      clsWithRequest(abilityOf([{ subject: 'Sale', action: 'update' }])),
    );
    const detail = await service.getSaleDetail(SALE_ID);
    expect(commentEvents(detail)).toEqual([]);
  });

  it('with no caller and no request ability, it fails closed (no comments)', async () => {
    const { service, comments } = build(clsWithRequest(undefined));
    const detail = await service.getSaleDetail(SALE_ID);
    expect(commentEvents(detail)).toEqual([]);
    expect(comments.findActiveBySale).not.toHaveBeenCalled();
  });

  // R3-cls-outside-context — the REAL ClsService (nestjs-cls 6) with no
  // active context (cron jobs, event handlers, sale-hold sweep): get(CLS_REQ)
  // must not throw and the detail must carry no comments (fail closed).
  it('with the real ClsService and no active CLS context, it does not throw and fails closed', async () => {
    const cls = new ClsService(new AsyncLocalStorage());
    expect(cls.isActive()).toBe(false);
    const { service, comments } = build(cls);
    const detail = await service.getSaleDetail(SALE_ID);
    expect(commentEvents(detail)).toEqual([]);
    expect(detail.timeline.map((e) => e.type)).toContain('SALE_REGISTERED');
    expect(comments.findActiveBySale).not.toHaveBeenCalled();
  });

  it('with the real ClsService inside a context that holds the request ability, it reads it', async () => {
    const cls = new ClsService(new AsyncLocalStorage());
    const { service } = build(cls);
    const detail = await cls.run(async () => {
      cls.set(CLS_REQ, {
        ability: abilityOf([{ subject: 'SaleComment', action: 'read' }]),
      });
      return service.getSaleDetail(SALE_ID);
    });
    expect(commentEvents(detail)).toHaveLength(1);
  });

  it('manage:all (super admin) sees the comments', async () => {
    const { service } = build();
    const detail = await service.getSaleDetail(
      SALE_ID,
      abilityOf([{ subject: 'all', action: 'manage' }]),
    );
    expect(commentEvents(detail)).toHaveLength(1);
  });
});
