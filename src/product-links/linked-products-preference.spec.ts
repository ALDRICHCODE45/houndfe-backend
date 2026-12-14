/**
 * linked-products / T1 (S8, doc 75 §7) — the per-person «¿Aplicar también
 * en…?» preference: `GET|PUT /me/preferences/linked-products`. Real
 * controller, the app's global validation pipe and an in-memory
 * `user_preferences` table; only the auth guards are replaced.
 */
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ActiveUserGuard } from '../auth/guards/active-user.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../shared/prisma/prisma.service';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import {
  LINKED_PRODUCTS_PREFERENCE_KEY,
  LinkedProductsPreference,
} from './linked-products-preference';
import { LinkedProductsPreferenceController } from './linked-products-preference.controller';
import { fakeMembershipDb } from './test-support/fake-membership-db';

class HeaderUserGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: unknown;
    }>();
    const userId = req.headers['x-test-user'];
    if (!userId) return false;
    req.user = {
      userId,
      email: `${userId}@x.invalid`,
      tenantId: req.headers['x-test-tenant'] ?? 't-centro',
      tenantSlug: 'centro',
      isSuperAdmin: false,
    };
    return true;
  }
}

const allow: CanActivate = { canActivate: () => true };
type SupertestApp = Parameters<typeof request>[0];

describe('linked-products preference (S8, doc 75 §7)', () => {
  let app: INestApplication;
  let db: ReturnType<typeof fakeMembershipDb>;
  const PATH = '/me/preferences/linked-products';
  const as = (userId: string, tenantId = 't-centro') => ({
    get: () =>
      request(app.getHttpServer() as SupertestApp)
        .get(PATH)
        .set('x-test-user', userId)
        .set('x-test-tenant', tenantId),
    put: (body: unknown) =>
      request(app.getHttpServer() as SupertestApp)
        .put(PATH)
        .set('x-test-user', userId)
        .set('x-test-tenant', tenantId)
        .send(body as object),
  });

  beforeEach(async () => {
    db = fakeMembershipDb({ tenants: [], memberships: [] });
    const moduleRef = await Test.createTestingModule({
      controllers: [LinkedProductsPreferenceController],
      providers: [
        LinkedProductsPreference,
        { provide: PrismaService, useValue: db },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(HeaderUserGuard)
      .overrideGuard(TenantContextGuard)
      .useValue(allow)
      .overrideGuard(ActiveUserGuard)
      .useValue(allow)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('uses the notification-preferences guards', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, LinkedProductsPreferenceController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, ActiveUserGuard]);
  });

  it('defaults to ASK when nothing is stored, uncached', async () => {
    const res = await as('u1').get().expect(200);
    expect(res.body).toEqual({ applyMode: 'ASK' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each(['ALL', 'ALL_EXCEPT_OWN', 'NEVER', 'ASK'])(
    'PUT %s persists it and GET returns it',
    async (applyMode) => {
      const put = await as('u1').put({ applyMode }).expect(200);
      expect(put.body).toEqual({ applyMode });
      expect(put.headers['cache-control']).toBe('no-store');
      await expect(as('u1').get()).resolves.toMatchObject({
        body: { applyMode },
      });
      expect(
        db.preferences.get(`u1\u0000${LINKED_PRODUCTS_PREFERENCE_KEY}`),
      ).toEqual({
        applyMode,
      });
    },
  );

  it('is per person and follows them across branches', async () => {
    await as('u1', 't-centro').put({ applyMode: 'NEVER' }).expect(200);
    await expect(as('u1', 't-norte').get()).resolves.toMatchObject({
      body: { applyMode: 'NEVER' },
    });
    await expect(as('u2', 't-centro').get()).resolves.toMatchObject({
      body: { applyMode: 'ASK' },
    });
  });

  it.each([
    { applyMode: 'ALWAYS' },
    { applyMode: 'all' },
    { applyMode: null },
    { applyMode: 1 },
    {},
    { applyMode: 'ALL', extra: true },
  ])('rejects %p with 400 and keeps the stored value', async (body) => {
    await as('u1').put({ applyMode: 'NEVER' }).expect(200);
    await as('u1').put(body).expect(400);
    await expect(as('u1').get()).resolves.toMatchObject({
      body: { applyMode: 'NEVER' },
    });
  });

  it('reads a corrupt stored value as the default ASK', async () => {
    db.preferences.set(`u1\u0000${LINKED_PRODUCTS_PREFERENCE_KEY}`, {
      applyMode: 'SOMETIMES',
    });
    await expect(as('u1').get()).resolves.toMatchObject({
      body: { applyMode: 'ASK' },
    });
  });
});
