/**
 * linked-customers / T15 (S3, S5, doc 76 §5.4; risk item 2, cross-tenant
 * PII reads) — `GET /customer-links/decisions/:id/compare` on real
 * PostgreSQL with real tenants, memberships and roles. Nothing is mocked:
 * BranchAuthority reads real memberships and the store runs its real
 * queries (oldest address, ACTIVE pets, latest CONFIRMED sale).
 */
import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { BranchAuthority } from '../../product-links/branch-authority';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { canonicalCustomerPair } from '../customer-link-groups.repository';
import { MatchTokenSealer } from '../duplicates/match-token';
import { CustomerLinkStore } from '../link/customer-link.store';
import { CustomerLinker } from '../link/customer-linker';
import { CustomerDecisions } from './customer-decisions.service';
import { CustomerDecisionStore } from './customer-decisions.store';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

const MONEY_OR_TRUST =
  /cents|amount|total|balance|credit|debt|isTrusted|trusted|paid|price/i;

const allKeys = (value: unknown): string[] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([k, v]) => [k, ...allKeys(v)])
    : [];

describeIfDb('Customer decision compare (PostgreSQL)', () => {
  const db = () => integrationPrisma();
  const prisma = Object.assign(
    Object.create(PrismaService.prototype) as PrismaService,
    integrationPrisma(),
  );
  const authority = new BranchAuthority(prisma, new CaslAbilityFactory(prisma));
  const linkStore = new CustomerLinkStore(prisma);
  const decisions = new CustomerDecisions(
    new CustomerDecisionStore(prisma),
    new CustomerLinker(linkStore, authority),
    linkStore,
    authority,
    new MatchTokenSealer('integration-secret-of-enough-length'),
  );

  const tenants: string[] = [];
  const users: string[] = [];
  let seq = 0;

  async function tenant(name: string, isActive = true) {
    const id = randomUUID();
    await db().tenant.create({
      data: { id, name, slug: `cmp-${id}`, isActive },
    });
    tenants.push(id);
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@customer-compare.invalid`,
        name: 'Ana Compara',
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Customer compare ${roleId}` },
    });
    for (const [action, subject] of grants) {
      const permission = await db().permission.upsert({
        where: { subject_action: { subject, action } },
        create: { subject, action },
        update: {},
      });
      await db().rolePermission.create({
        data: { roleId, permissionId: permission.id },
      });
    }
    await db().tenantMembership.create({ data: { tenantId, userId, roleId } });
  }

  async function customer(
    tenantId: string,
    firstName: string,
    opts: { archived?: boolean; createdAt?: Date } = {},
  ) {
    return db().customer.create({
      data: {
        tenantId,
        firstName,
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: `${firstName.toLowerCase()}@mail.mx`,
        rfc: 'PERR800101AB1',
        // Money and trust must never reach the compare.
        isTrusted: true,
        creditEnabled: true,
        creditLimitCents: 500000,
        archivedAt: opts.archived ? new Date() : null,
        createdAt: opts.createdAt,
      },
    });
  }

  async function address(
    tenantId: string,
    customerId: string,
    street: string,
    createdAt: Date,
  ) {
    await db().customerAddress.create({
      data: {
        tenantId,
        customerId,
        street,
        exteriorNumber: '10',
        interiorNumber: 'B',
        neighborhood: 'Centro',
        municipality: 'Puebla',
        city: 'Puebla',
        state: 'Puebla',
        zipCode: '72000',
        carrierPhone: '5599999999',
        createdAt,
      },
    });
  }

  async function pet(
    tenantId: string,
    customerId: string,
    name: string,
    status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE',
  ) {
    await db().customerPet.create({
      data: {
        tenantId,
        customerId,
        name,
        nameKey: name.toLowerCase(),
        species: 'DOG',
        status,
        createdVia: 'POS',
      },
    });
  }

  async function sale(
    tenantId: string,
    userId: string,
    customerId: string,
    status: 'DRAFT' | 'CONFIRMED' | 'CANCELED',
    confirmedAt: Date | null,
  ) {
    const id = randomUUID();
    await db().sale.create({
      data: {
        id,
        tenantId,
        userId,
        customerId,
        status,
        channel: 'POS',
        folio: `CMP-${++seq}-${id.slice(0, 6)}`,
        totalCents: 12345,
        confirmedAt,
      },
    });
  }

  async function decision(
    actor: string,
    mine: { tenantId: string; id: string },
    other: { tenantId: string; id: string },
    status: 'PENDING' | 'DISTINCT' = 'PENDING',
  ) {
    const row = await db().customerPairDecision.create({
      data: {
        ...canonicalCustomerPair(
          { tenantId: mine.tenantId, customerId: mine.id },
          { tenantId: other.tenantId, customerId: other.id },
        ),
        status,
        matchedBy: ['PHONE'],
        createdById: actor,
      },
      select: { id: true },
    });
    return row.id;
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

  /**
   * Centro (session: read Customer + CustomerPhone), Norte (member with
   * read:Customer, no phone), Sur (member without read), Foránea (not a
   * member), Cerrada (inactive, member with read).
   */
  async function world() {
    const actor = await user();
    const seller = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const foreign = await tenant('Foránea');
    const closed = await tenant('Cerrada', false);
    await member(actor, centro, [
      ['read', 'Customer'],
      ['read', 'CustomerPhone'],
    ]);
    await member(actor, norte, [['read', 'Customer']]);
    await member(actor, sur, [['update', 'Customer']]);
    await member(actor, closed, [
      ['read', 'Customer'],
      ['read', 'CustomerPhone'],
    ]);
    for (const t of [centro, norte, sur, foreign, closed]) {
      await member(seller, t, []);
    }
    const created = new Date('2026-03-04T05:06:07.000Z');
    const c = await customer(centro, 'Roberto', { createdAt: created });
    // Archived customers are still compared.
    const n = await customer(norte, 'Beto', { archived: true });
    const s = await customer(sur, 'Rob');
    const f = await customer(foreign, 'Robert');
    const z = await customer(closed, 'Bob');

    await address(norte, n.id, 'Segunda', new Date('2026-05-01T00:00:00Z'));
    await address(norte, n.id, 'Primera', new Date('2026-04-01T00:00:00Z'));
    await pet(norte, n.id, 'Firulais');
    await pet(norte, n.id, 'Michi');
    await pet(norte, n.id, 'Viejo', 'ARCHIVED');
    const lastNorte = new Date('2026-11-20T12:00:00.000Z');
    await sale(
      norte,
      seller,
      n.id,
      'CONFIRMED',
      new Date('2026-10-01T00:00:00Z'),
    );
    await sale(norte, seller, n.id, 'CONFIRMED', lastNorte);
    // Newer but not CONFIRMED: never the last purchase.
    await sale(
      norte,
      seller,
      n.id,
      'CANCELED',
      new Date('2026-12-01T00:00:00Z'),
    );
    await sale(norte, seller, n.id, 'DRAFT', null);
    // A sale of the same person in ANOTHER branch: never counted in Norte.
    await sale(
      sur,
      seller,
      s.id,
      'CONFIRMED',
      new Date('2026-12-05T00:00:00Z'),
    );

    return {
      actor,
      centro,
      norte,
      sur,
      foreign,
      closed,
      c,
      n,
      s,
      f,
      z,
      created,
      lastNorte,
    };
  }

  afterAll(async () => {
    if (tenants.length) {
      await db().tenant.deleteMany({ where: { id: { in: tenants } } });
    }
    if (users.length) {
      await db().user.deleteMany({ where: { id: { in: users } } });
    }
    await disconnectIntegrationPrisma();
  });

  it('member with read:Customer on the other side: READ with key fields (oldest address, ACTIVE pets, latest CONFIRMED sale THERE); phone redacted without read:CustomerPhone there; archived compared; no money', async () => {
    const w = await world();
    const id = await decision(w.actor, w.c, w.n);
    const view = await decisions.compare(w.actor, w.centro, id);
    expect(view).toEqual({
      decisionId: id,
      status: 'PENDING',
      matchedBy: ['PHONE'],
      sides: [
        {
          tenantId: w.centro,
          branchName: 'Centro',
          access: 'READ',
          customerId: w.c.id,
          customerName: 'Roberto Pérez',
          fields: {
            phone: { phoneCountryCode: '52', phone: '5512345678' },
            email: 'roberto@mail.mx',
            rfc: 'PERR800101AB1',
            firstAddress: null,
            petsCount: 0,
            createdAt: w.created.toISOString(),
            lastPurchaseAt: null,
          },
        },
        {
          tenantId: w.norte,
          branchName: 'Norte',
          access: 'READ',
          customerId: w.n.id,
          customerName: 'Beto Pérez',
          fields: {
            phone: { redacted: true },
            email: 'beto@mail.mx',
            rfc: 'PERR800101AB1',
            firstAddress: {
              street: 'Primera',
              exteriorNumber: '10',
              neighborhood: 'Centro',
              city: 'Puebla',
              state: 'Puebla',
              zipCode: '72000',
            },
            petsCount: 2,
            createdAt: w.n.createdAt.toISOString(),
            lastPurchaseAt: w.lastNorte.toISOString(),
          },
        },
      ],
    });
    expect(allKeys(view).filter((k) => MONEY_OR_TRUST.test(k))).toEqual([]);

    // Seen from Norte, the sides swap; Centro is READ with its phone.
    const fromNorte = await decisions.compare(w.actor, w.norte, id);
    expect(fromNorte.sides[0]).toMatchObject({
      tenantId: w.norte,
      customerId: w.n.id,
      fields: { phone: { redacted: true } },
    });
    expect(fromNorte.sides[1]).toMatchObject({
      tenantId: w.centro,
      access: 'READ',
      customerId: w.c.id,
      fields: { phone: { phoneCountryCode: '52', phone: '5512345678' } },
    });
  });

  it('member WITHOUT read:Customer, non-member and inactive branch: NONE = customer name + branch only', async () => {
    const w = await world();
    for (const [other, branchName, customerName] of [
      [w.s, 'Sur', 'Rob Pérez'],
      [w.f, 'Foránea', 'Robert Pérez'],
      [w.z, 'Cerrada', 'Bob Pérez'],
    ] as const) {
      const id = await decision(w.actor, w.c, other, 'DISTINCT');
      const view = await decisions.compare(w.actor, w.centro, id);
      expect(view.status).toBe('DISTINCT');
      expect(view.sides[0]).toMatchObject({
        access: 'READ',
        customerId: w.c.id,
      });
      expect(view.sides[1]).toEqual({
        tenantId: other.tenantId,
        branchName,
        access: 'NONE',
        customerId: null,
        customerName,
      });
    }
  });

  it('404 DECISION_NOT_FOUND for a decision not involving the session branch, or an unknown id', async () => {
    const w = await world();
    const id = await decision(w.actor, w.n, w.s);
    expect(await httpError(decisions.compare(w.actor, w.centro, id))).toEqual({
      status: 404,
      code: 'DECISION_NOT_FOUND',
    });
    expect(
      await httpError(decisions.compare(w.actor, w.centro, randomUUID())),
    ).toEqual({ status: 404, code: 'DECISION_NOT_FOUND' });
  });
});
