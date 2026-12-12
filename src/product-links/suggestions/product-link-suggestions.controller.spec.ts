/**
 * linked-products / T9 (S9, S13, doc 75 §6.1, §6.5) — routes: guards and
 * `read:Product` in the session branch on every handler, the person and
 * branch from the token only, query parsing (tenantIds list, boolean flags,
 * limit ≤ 50) and body limits (≤ 200 pairs).
 */
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { ProductLinkDismissals } from './product-link-dismissals.service';
import { ProductLinkSuggestionsController } from './product-link-suggestions.controller';
import { ProductLinkSuggestions } from './product-link-suggestions.service';

const P1 = '7d4c2f7e-2b7a-4e55-9d0e-0a1c2b3d4e5f';
const P2 = '8d4c2f7e-2b7a-4e55-9d0e-0a1c2b3d4e5f';
const D1 = '9d4c2f7e-2b7a-4e55-9d0e-0a1c2b3d4e5f';

class TokenUserGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ user?: unknown }>();
    req.user = {
      userId: 'u1',
      email: 'u1@x.invalid',
      tenantId: 't-centro',
      tenantSlug: 'centro',
      isSuperAdmin: false,
    };
    return true;
  }
}

const allow: CanActivate = { canActivate: () => true };
type SupertestApp = Parameters<typeof request>[0];

describe('ProductLinkSuggestionsController (T9)', () => {
  let app: INestApplication;
  const suggestions = { list: jest.fn() };
  const dismissals = {
    dismiss: jest.fn(),
    list: jest.fn(),
    undo: jest.fn(),
  };
  const http = () => request(app.getHttpServer() as SupertestApp);

  beforeEach(async () => {
    for (const fn of [suggestions.list, ...Object.values(dismissals)])
      fn.mockReset();
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductLinkSuggestionsController],
      providers: [
        { provide: ProductLinkSuggestions, useValue: suggestions },
        { provide: ProductLinkDismissals, useValue: dismissals },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TokenUserGuard)
      .overrideGuard(TenantContextGuard)
      .useValue(allow)
      .overrideGuard(PermissionsGuard)
      .useValue(allow)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it.each(['suggestions', 'dismiss', 'dismissals', 'undismiss'])(
    '%s is guarded and needs read:Product in the session branch',
    (handler) => {
      expect(
        Reflect.getMetadata(GUARDS_METADATA, ProductLinkSuggestionsController),
      ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
      expect(
        Reflect.getMetadata(
          PERMISSIONS_KEY,
          Object.getOwnPropertyDescriptor(
            ProductLinkSuggestionsController.prototype,
            handler,
          )?.value as object,
        ),
      ).toEqual([['read', 'Product']]);
    },
  );

  it('GET /product-links/suggestions parses the query', async () => {
    suggestions.list.mockResolvedValue({ items: [], nextCursor: null });
    const res = await http()
      .get(
        '/product-links/suggestions?tenantIds=t-norte,%20t-sur&includePossible=true&includeDismissed=false&onlyUnlinked=false&q=croq&cursor=abc&limit=10',
      )
      .expect(200);
    expect(res.body).toEqual({ items: [], nextCursor: null });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(suggestions.list).toHaveBeenCalledWith('u1', 't-centro', {
      tenantIds: ['t-norte', 't-sur'],
      includePossible: true,
      includeDismissed: false,
      onlyUnlinked: false,
      q: 'croq',
      cursor: 'abc',
      limit: 10,
    });
  });

  it('GET /product-links/suggestions with no query uses the defaults', async () => {
    suggestions.list.mockResolvedValue({ items: [], nextCursor: null });
    await http().get('/product-links/suggestions').expect(200);
    expect(suggestions.list).toHaveBeenCalledWith('u1', 't-centro', {});
  });

  it.each(['limit=51', 'limit=0', 'limit=x', 'includePossible=maybe'])(
    'GET /product-links/suggestions?%s → 400',
    async (query) => {
      await http().get(`/product-links/suggestions?${query}`).expect(400);
      expect(suggestions.list).not.toHaveBeenCalled();
    },
  );

  const pair = {
    a: { tenantId: 't-centro', productId: P1 },
    b: { tenantId: 't-norte', productId: P2 },
  };

  it('POST /product-links/dismissals → 200 with a result per pair', async () => {
    dismissals.dismiss.mockResolvedValue({
      results: [{ status: 'DISMISSED', id: D1 }],
    });
    const res = await http()
      .post('/product-links/dismissals')
      .send({ pairs: [pair] })
      .expect(200);
    expect(res.body).toEqual({ results: [{ status: 'DISMISSED', id: D1 }] });
    expect(dismissals.dismiss).toHaveBeenCalledWith('u1', 't-centro', [pair]);
  });

  it.each([
    ['more than 200 pairs', { pairs: Array.from({ length: 201 }, () => pair) }],
    ['no pairs', { pairs: [] }],
    ['a malformed side', { pairs: [{ a: pair.a, b: { tenantId: 't' } }] }],
  ])('POST /product-links/dismissals with %s → 400', async (_n, body) => {
    await http().post('/product-links/dismissals').send(body).expect(400);
    expect(dismissals.dismiss).not.toHaveBeenCalled();
  });

  it('GET /product-links/dismissals?productId= lists them', async () => {
    dismissals.list.mockResolvedValue({ items: [] });
    await http().get(`/product-links/dismissals?productId=${P1}`).expect(200);
    expect(dismissals.list).toHaveBeenCalledWith('u1', 't-centro', P1);
    await http().get('/product-links/dismissals').expect(400);
  });

  it('DELETE /product-links/dismissals/:id → 204', async () => {
    dismissals.undo.mockResolvedValue(undefined);
    await http().delete(`/product-links/dismissals/${D1}`).expect(204);
    expect(dismissals.undo).toHaveBeenCalledWith('u1', 't-centro', D1);
    await http().delete('/product-links/dismissals/nope').expect(400);
  });
});
