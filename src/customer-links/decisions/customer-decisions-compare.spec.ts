/**
 * linked-customers / T15 (S3, S5, doc 76 §5.4) — the read-only compare of a
 * decision pair: `GET /customer-links/decisions/:id/compare`. Each side's
 * key fields only with an active membership and read:Customer in THAT
 * side's branch (the session side always); the phone only with
 * read:CustomerPhone there; NONE = customer name + branch only. Never
 * money, isTrusted or sales amounts.
 */
import { HttpException } from '@nestjs/common';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type {
  BranchAccess,
  BranchAuthority,
} from '../../product-links/branch-authority';
import type { MatchTokenSealer } from '../duplicates/match-token';
import type { CustomerLinker } from '../link/customer-linker';
import type { CustomerLinkStore } from '../link/customer-link.store';
import { CustomerDecisionsController } from './customer-decisions.controller';
import { CustomerDecisions } from './customer-decisions.service';
import type {
  CompareSideRow,
  CustomerDecisionStore,
  DecisionRow,
} from './customer-decisions.store';

const ability = (...grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const READ_ALL = ability(['read', 'Customer'], ['read', 'CustomerPhone']);

const DECISION: DecisionRow = {
  id: 'd1',
  status: 'PENDING',
  matchedBy: ['PHONE', 'EMAIL'],
  mine: { tenantId: 'centro', customerId: 'c1' },
  other: { tenantId: 'norte', customerId: 'n1' },
};

const detail = (over: Partial<NonNullable<CompareSideRow['detail']>> = {}) => ({
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@mail.mx',
  rfc: 'PERR800101AB1',
  createdAt: new Date('2026-01-02T03:04:05.000Z'),
  firstAddress: {
    street: 'Juárez',
    exteriorNumber: '10',
    neighborhood: 'Centro',
    city: 'Puebla',
    state: 'Puebla',
    zipCode: '72000',
  },
  petsCount: 2,
  lastPurchaseAt: new Date('2026-12-01T10:00:00.000Z'),
  ...over,
});

const row = (
  tenantId: string,
  withDetail: boolean,
  over: Partial<NonNullable<CompareSideRow['detail']>> = {},
): CompareSideRow => ({
  customerName: tenantId === 'centro' ? 'Roberto Pérez' : 'Beto Pérez',
  branchName: tenantId === 'centro' ? 'Centro' : 'Norte',
  detail: withDetail ? detail(over) : null,
});

interface Opts {
  found?: DecisionRow | null;
  access?: Record<string, BranchAccess>;
  session?: AppAbility;
  rows?: Record<string, CompareSideRow | null>;
}

function setup(opts: Opts = {}) {
  const access: Record<string, BranchAccess> = {
    norte: { kind: 'OK', ability: READ_ALL },
    ...opts.access,
  };
  const store = {
    findForBranch: jest.fn((id: string, tenantId: string) =>
      Promise.resolve(
        opts.found === undefined
          ? id === 'd1' && tenantId === 'centro'
            ? DECISION
            : null
          : opts.found,
      ),
    ),
    compareSide: jest.fn(
      (ref: { tenantId: string; customerId: string }, withDetail: boolean) =>
        Promise.resolve(
          opts.rows && ref.tenantId in opts.rows
            ? opts.rows[ref.tenantId]
            : row(ref.tenantId, withDetail),
        ),
    ),
  };
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(access[t] ?? { kind: 'NOT_A_MEMBER' }),
    ),
    abilityIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(t === 'centro' ? (opts.session ?? READ_ALL) : ability()),
    ),
  };
  const service = new CustomerDecisions(
    store as unknown as CustomerDecisionStore,
    {} as CustomerLinker,
    {} as CustomerLinkStore,
    authority as unknown as BranchAuthority,
    {} as MatchTokenSealer,
  );
  const compare = (id = 'd1') => service.compare('ana', 'centro', id);
  return { service, store, authority, compare };
}

async function httpError(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HttpException);
    const h = e as HttpException;
    return {
      status: h.getStatus(),
      code: (h.getResponse() as { code: string }).code,
    };
  }
  throw new Error('expected an HttpException');
}

const FIELDS_READ = {
  phone: { phoneCountryCode: '52', phone: '5512345678' },
  email: 'roberto@mail.mx',
  rfc: 'PERR800101AB1',
  firstAddress: {
    street: 'Juárez',
    exteriorNumber: '10',
    neighborhood: 'Centro',
    city: 'Puebla',
    state: 'Puebla',
    zipCode: '72000',
  },
  petsCount: 2,
  createdAt: '2026-01-02T03:04:05.000Z',
  lastPurchaseAt: '2026-12-01T10:00:00.000Z',
};

const MONEY_OR_TRUST =
  /cents|amount|total|balance|credit|debt|isTrusted|trusted|paid|price/i;

const allKeys = (value: unknown): string[] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([k, v]) => [k, ...allKeys(v)])
    : [];

describe('CustomerDecisions.compare — GET /customer-links/decisions/:id/compare (doc 76 §5.4)', () => {
  it('both sides readable: mine first, then other; READ with every key field', async () => {
    const { compare, store } = setup();
    expect(await compare()).toEqual({
      decisionId: 'd1',
      status: 'PENDING',
      matchedBy: ['PHONE', 'EMAIL'],
      sides: [
        {
          tenantId: 'centro',
          branchName: 'Centro',
          access: 'READ',
          customerId: 'c1',
          customerName: 'Roberto Pérez',
          fields: FIELDS_READ,
        },
        {
          tenantId: 'norte',
          branchName: 'Norte',
          access: 'READ',
          customerId: 'n1',
          customerName: 'Beto Pérez',
          fields: FIELDS_READ,
        },
      ],
    });
    expect(store.findForBranch).toHaveBeenCalledWith('d1', 'centro');
    expect(store.compareSide).toHaveBeenCalledWith(
      { tenantId: 'centro', customerId: 'c1' },
      true,
    );
    expect(store.compareSide).toHaveBeenCalledWith(
      { tenantId: 'norte', customerId: 'n1' },
      true,
    );
  });

  it('a DISTINCT decision is compared too', async () => {
    const { compare } = setup({
      found: { ...DECISION, status: 'DISTINCT', matchedBy: ['EMAIL'] },
    });
    const view = await compare();
    expect(view.status).toBe('DISTINCT');
    expect(view.matchedBy).toEqual(['EMAIL']);
  });

  it('404 DECISION_NOT_FOUND when the decision does not exist or does not involve the session branch (same rule as DELETE); nothing of either customer is read', async () => {
    const { compare, store, authority } = setup({ found: null });
    expect(await httpError(compare('d-other'))).toEqual({
      status: 404,
      code: 'DECISION_NOT_FOUND',
    });
    expect(store.compareSide).not.toHaveBeenCalled();
    expect(authority.accessIn).not.toHaveBeenCalled();
  });

  it('404 DECISION_NOT_FOUND when a customer vanished meanwhile', async () => {
    const { compare } = setup({ rows: { norte: null } });
    expect(await httpError(compare())).toEqual({
      status: 404,
      code: 'DECISION_NOT_FOUND',
    });
  });

  it.each<[string, BranchAccess | undefined]>([
    ['not a member', undefined],
    ['member of an inactive branch', { kind: 'TENANT_INACTIVE' }],
    [
      'member without read:Customer',
      { kind: 'OK', ability: ability(['update', 'Customer']) },
    ],
  ])(
    'other side NONE (%s): name + branch only, customerId null, no fields, its details never read',
    async (_label, otherAccess) => {
      const { compare, store } = setup({
        access: otherAccess
          ? { norte: otherAccess }
          : { norte: undefined as never },
      });
      const view = await compare();
      expect(view.sides[1]).toEqual({
        tenantId: 'norte',
        branchName: 'Norte',
        access: 'NONE',
        customerId: null,
        customerName: 'Beto Pérez',
      });
      expect('fields' in view.sides[1]).toBe(false);
      expect(store.compareSide).toHaveBeenCalledWith(
        { tenantId: 'norte', customerId: 'n1' },
        false,
      );
      // The session side is always READ.
      expect(view.sides[0]).toMatchObject({ access: 'READ', customerId: 'c1' });
    },
  );

  it('phone redacted per branch: without read:CustomerPhone THERE → {redacted:true}; the other keys stay', async () => {
    const { compare } = setup({
      session: ability(['read', 'Customer']),
      access: {
        norte: { kind: 'OK', ability: READ_ALL },
      },
    });
    const view = await compare();
    expect(view.sides[0].fields).toEqual({
      ...FIELDS_READ,
      phone: { redacted: true },
    });
    expect(view.sides[1].fields?.phone).toEqual({
      phoneCountryCode: '52',
      phone: '5512345678',
    });

    const other = setup({
      access: {
        norte: { kind: 'OK', ability: ability(['read', 'Customer']) },
      },
    });
    const v2 = await other.compare();
    expect(v2.sides[0].fields?.phone).toEqual({
      phoneCountryCode: '52',
      phone: '5512345678',
    });
    expect(v2.sides[1].fields?.phone).toEqual({ redacted: true });
  });

  it('no phone stored → phone null (with read:CustomerPhone); no address, no purchase → nulls; 0 pets', async () => {
    const { compare } = setup({
      rows: {
        norte: {
          ...row('norte', true),
          detail: detail({
            phoneCountryCode: null,
            phone: null,
            firstAddress: null,
            petsCount: 0,
            lastPurchaseAt: null,
            email: null,
            rfc: null,
          }),
        },
      },
    });
    const view = await compare();
    expect(view.sides[1].fields).toEqual({
      phone: null,
      email: null,
      rfc: null,
      firstAddress: null,
      petsCount: 0,
      createdAt: '2026-01-02T03:04:05.000Z',
      lastPurchaseAt: null,
    });
  });

  it('archived customers are still compared (the store does not filter them out)', async () => {
    // The store contract is "archived included"; the service never asks
    // for an archive state, so an archived side keeps its fields.
    const { compare } = setup();
    const view = await compare();
    expect(view.sides.every((s) => s.access === 'READ')).toBe(true);
  });

  it('never money, isTrusted or sales amounts in the output', async () => {
    const { compare } = setup();
    const keys = allKeys(await compare());
    expect(keys.filter((k) => MONEY_OR_TRUST.test(k))).toEqual([]);
  });

  it('route: read:Customer in the session branch', () => {
    const fn = (
      CustomerDecisionsController.prototype as unknown as Record<string, object>
    ).compare;
    expect(fn).toBeDefined();
    expect(Reflect.getMetadata(PERMISSIONS_KEY, fn)).toEqual([
      ['read', 'Customer'],
    ]);
    expect(Reflect.getMetadata('__headers__', fn)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });
});
