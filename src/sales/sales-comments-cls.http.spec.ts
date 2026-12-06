/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped */
/**
 * audit-decisions-r2 / T1 (S1) — R3-cls-wiring-unproved. Mutation responses
 * that return the sale detail (PATCH /sales/:id/due-date →
 * SalesService.setDueDate → getSaleDetail(saleId), no explicit caller) gate
 * the COMMENT events with the ability the REAL PermissionsGuard attached to
 * the request, read back through the REAL ClsModule (same config as
 * app.module: global, middleware mounted, saveReq default). Only the ability
 * source (CaslAbilityFactory → DB) and the persistence ports are faked.
 */
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { ClsModule, ClsService } from 'nestjs-cls';
import request from 'supertest';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import {
  CASHIER_DEFAULT_GRANTS,
  DRIVER_DEFAULT_GRANTS,
  MANAGER_DEFAULT_GRANTS,
  type RoleGrant,
} from '../auth/authorization/domain/default-roles';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { SalesQueryController } from './sales-query.controller';
import { SalesService } from './sales.service';

const SALE_ID = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';

const abilityOf = (grants: readonly RoleGrant[]): AppAbility => {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const { action, subject } of grants) can(action, subject);
  return build();
};

/** A role that edits sales but lacks read:SaleComment. */
const NO_COMMENTS: RoleGrant[] = [
  { subject: 'Sale', action: 'read' },
  { subject: 'Sale', action: 'update' },
];
const ROLES: Record<string, readonly RoleGrant[]> = {
  manager: MANAGER_DEFAULT_GRANTS,
  cashier: CASHIER_DEFAULT_GRANTS,
  'no-comments': NO_COMMENTS,
  driver: DRIVER_DEFAULT_GRANTS,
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
  paidCents: 0,
  debtCents: 2000,
  changeDueCents: 0,
  paymentStatus: 'PENDING',
  deliveryStatus: 'DELIVERED',
  customer: null,
  cashier: { id: 'u1', name: 'Caja 1' },
  seller: null,
  items: [],
  payments: [],
});

describe('PATCH /sales/:id/due-date — COMMENT events follow the request ability via the real ClsModule (S1)', () => {
  let app: INestApplication;
  const findActiveBySale = jest.fn();

  beforeAll(async () => {
    const saleRepo = {
      findById: jest.fn().mockResolvedValue({
        status: 'CONFIRMED',
        setDueDate: jest.fn(),
      }),
      save: jest.fn().mockResolvedValue(undefined),
      findOneWithRelations: jest.fn().mockImplementation(() => saleRow()),
    };
    findActiveBySale.mockResolvedValue([
      {
        id: 'comment-1',
        saleId: SALE_ID,
        body: 'Entregar por la puerta lateral',
        createdAt: new Date('2026-05-08T10:40:00.000Z'),
        author: { id: 'u2', name: 'Supervisor' },
      },
    ]);

    const moduleRef = await Test.createTestingModule({
      // The exact ClsModule config of app.module.
      imports: [
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
      ],
      controllers: [SalesQueryController],
      providers: [
        PermissionsGuard,
        {
          // The ability source is the only auth piece faked: the role comes
          // from the x-test-role header instead of the database.
          provide: CaslAbilityFactory,
          useValue: {
            createForUser: (userId: string) =>
              Promise.resolve(abilityOf(ROLES[userId] ?? [])),
          },
        },
        {
          provide: SalesService,
          inject: [ClsService],
          useFactory: (cls: ClsService) =>
            new (SalesService as unknown as new (
              ...a: unknown[]
            ) => SalesService)(
              saleRepo,
              {},
              { emit: jest.fn() },
              { publish: jest.fn() },
              {
                getTenantId: () => 'tenant-1',
                getClient: () => ({
                  globalPriceList: {
                    findFirst: jest.fn().mockResolvedValue(null),
                  },
                }),
              },
              { findActiveBySale },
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
            ),
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => {
            getRequest: () => {
              headers: Record<string, string>;
              user?: unknown;
            };
          };
        }) => {
          const req = context.switchToHttp().getRequest();
          req.user = {
            userId: req.headers['x-test-role'],
            email: 'u@test.com',
            tenantId: 'tenant-1',
            tenantSlug: 't',
            isSuperAdmin: false,
          };
          return true;
        },
      })
      .overrideGuard(TenantContextGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => findActiveBySale.mockClear());

  const patchDueDate = (role: string) =>
    request(app.getHttpServer())
      .patch(`/sales/${SALE_ID}/due-date`)
      .set('x-test-role', role)
      .send({ dueDate: null });

  const commentEvents = (body: { timeline: Array<{ type: string }> }) =>
    body.timeline.filter((event) => event.type === 'COMMENT');

  it.each(['manager', 'cashier'])(
    'the factory %s (read:SaleComment) sees the COMMENT events in the response',
    async (role) => {
      const response = await patchDueDate(role);
      expect(response.status).toBe(200);
      expect(commentEvents(response.body)).toEqual([
        expect.objectContaining({
          type: 'COMMENT',
          commentId: 'comment-1',
          body: 'Entregar por la puerta lateral',
        }),
      ]);
    },
  );

  it('a role with update:Sale but without read:SaleComment gets no COMMENT events', async () => {
    const response = await patchDueDate('no-comments');
    expect(response.status).toBe(200);
    expect(commentEvents(response.body)).toEqual([]);
    expect(
      response.body.timeline.map((e: { type: string }) => e.type),
    ).toContain('SALE_REGISTERED');
    expect(findActiveBySale).not.toHaveBeenCalled();
  });

  it('the real PermissionsGuard still answers 403 without update:Sale', async () => {
    const response = await patchDueDate('driver');
    expect(response.status).toBe(403);
  });

  it('abilities do not leak between concurrent requests (one CLS context each)', async () => {
    const [withComments, without] = await Promise.all([
      patchDueDate('manager'),
      patchDueDate('no-comments'),
    ]);
    expect(commentEvents(withComments.body)).toHaveLength(1);
    expect(commentEvents(without.body)).toEqual([]);
  });
});
