/**
 * linked-products / T6 (S9, S10, S11, S12) — the structural keys of apply
 * against REAL PostgreSQL with the real JWT → tenant → CASL guard chain and
 * two real branches (Centro = session, Norte = linked target). Object
 * storage is the ONLY fake (in-memory bucket behind STORAGE_PORT; no object
 * storage in this env):
 *   - addVariant creates the source variant in Norte with stock 0, its price,
 *     and the variant link pair; again → UNCHANGED;
 *   - removeVariant (after the source deleted its variant) deletes Norte's
 *     linked variant and its link row; again → UNCHANGED;
 *   - archiveProduct then restoreProduct round-trip;
 *   - images replaces Norte's images with NEW file rows (copied objects) of
 *     Norte, deletes the replaced file, then reads sameAsSource / UNCHANGED;
 *     a storage failure leaves Norte's images untouched (VALIDATION
 *     IMAGES_NOT_COPIED);
 *   - T7: removeVariant of a variant with stock there is refused (SKIPPED
 *     VALIDATION LINKED_VARIANT_HAS_STOCK, no movement, nothing deleted);
 *     addVariant without read:ProductCost in Centro creates the variant
 *     without its cost (warnings COST_NOT_COPIED).
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../auth/infrastructure/strategies/jwt.strategy';
import {
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../../delivery-zones/test-support/delivery-zone-world';
import {
  STORAGE_PORT,
  type IStoragePort,
} from '../../files/domain/storage.port';
import { ProductsModule } from '../../products/products.module';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { type BranchAccess, BranchAuthority } from '../branch-authority';
import { ProductLinksModule } from '../product-links.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

type Res = { body: unknown };
/** The single target result of an apply response. */
const resultOf = (res: Res) =>
  (res.body as { results: Array<Record<string, unknown>> }).results[0];
/** sameAsSource of `images` in the single branch of a preview response. */
const imagesSame = (res: Res) =>
  (
    res.body as {
      branches: Array<{ fields: { images: { sameAsSource: boolean } } }>;
    }
  ).branches[0].fields.images.sameAsSource;

describeIfDb(
  'linked apply structural keys (PostgreSQL, linked-products T6)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const groupIds: string[] = [];
    const priceListIds: string[] = [];
    const users: string[] = [];
    const bucket = new Map<string, string>();
    const storage: IStoragePort = {
      upload: ({ key, buffer }) => {
        bucket.set(key, buffer.toString('base64'));
        return Promise.resolve({ key, url: `https://bucket.test/${key}` });
      },
      copy: ({ sourceKey, key }) => {
        const bytes = bucket.get(sourceKey);
        if (bytes === undefined) return Promise.reject(new Error('NoSuchKey'));
        bucket.set(key, bytes);
        return Promise.resolve({ key, url: `https://bucket.test/${key}` });
      },
      delete: (key) => {
        bucket.delete(key);
        return Promise.resolve();
      },
      getPublicUrl: (key) => `https://bucket.test/${key}`,
    };
    let app: INestApplication;
    const server = () => app.getHttpServer() as App;

    beforeAll(async () => {
      // createZoneTestApp's graph, plus the storage fake.
      const moduleRef = await Test.createTestingModule({
        imports: [
          PassportModule.register({ defaultStrategy: 'jwt' }),
          ClsModule.forRoot({ global: true, middleware: { mount: true } }),
          DatabaseModule,
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [
              () => ({
                PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
                JWT_SECRET: TEST_JWT_SECRET,
                JWT_REFRESH_SECRET: 'linked-structural-refresh',
                SPACES_BUCKET: 'unused',
                SPACES_ENDPOINT: 'https://unused.invalid',
                SPACES_REGION: 'unused',
                SPACES_ACCESS_KEY_ID: 'unused',
                SPACES_SECRET_ACCESS_KEY: 'unused',
                SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
                SPACES_UPLOAD_MAX_MB: '5',
              }),
            ],
          }),
          EventEmitterModule.forRoot(),
          ProductsModule,
          ProductLinksModule,
        ],
        providers: [
          JwtStrategy,
          JwtAuthGuard,
          TenantContextGuard,
          PermissionsGuard,
          CaslAbilityFactory,
          {
            provide: ConfigService,
            useValue: {
              getOrThrow: () => TEST_JWT_SECRET,
              get: () => TEST_JWT_SECRET,
            },
          },
        ],
      })
        .overrideProvider(STORAGE_PORT)
        .useValue(storage)
        .compile();
      app = moduleRef.createNestApplication();
      app.useGlobalPipes(createAppValidationPipe());
      app.useGlobalFilters(
        new DomainExceptionFilter(),
        new PrismaExceptionFilter(),
      );
      await app.init();
    });

    afterEach(async () => {
      await prisma.productLinkEvent.deleteMany({
        where: { actorId: { in: users } },
      });
      await prisma.productLinkGroup.deleteMany({
        where: { id: { in: groupIds } },
      });
      await world.cleanup();
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: priceListIds } },
      });
      groupIds.length = 0;
      priceListIds.length = 0;
      users.length = 0;
      bucket.clear();
    });

    afterAll(async () => {
      await app?.close();
      await disconnectWorldPrisma();
    });

    async function alsoMemberOf(
      userId: string,
      tenantId: string,
      grants: string[],
    ) {
      const role = await prisma.role.create({
        data: { tenantId, name: `linked-${randomUUID()}` },
      });
      for (const grant of grants) {
        const [subject, action] = grant.split(':');
        const permission = await prisma.permission.upsert({
          where: { subject_action: { subject, action } },
          update: {},
          create: { subject, action, description: `${action} ${subject}` },
        });
        await prisma.rolePermission.create({
          data: { roleId: role.id, permissionId: permission.id },
        });
      }
      await prisma.tenantMembership.create({
        data: { userId, tenantId, roleId: role.id },
      });
    }

    /** Centro + Norte, a person editing (and deleting) in Norte, a group. */
    async function linkedPair(hasVariants: boolean) {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      const person = await world.member(centro, 'Gerente estructura', [
        'Product:read',
      ]);
      users.push(person.userId);
      await alsoMemberOf(person.userId, norte, [
        'Product:read',
        'Product:update',
        'Product:delete',
      ]);
      const pc = await prisma.product.create({
        data: { tenantId: centro, name: 'Playera', hasVariants },
      });
      const pn = await prisma.product.create({
        data: { tenantId: norte, name: 'Playera', hasVariants },
      });
      const group = await prisma.productLinkGroup.create({ data: {} });
      groupIds.push(group.id);
      for (const m of [
        { tenantId: centro, productId: pc.id },
        { tenantId: norte, productId: pn.id },
      ]) {
        await prisma.productLinkMember.create({
          data: { groupId: group.id, ...m, origin: 'COPY' },
        });
      }
      const auth = { Authorization: `Bearer ${person.token}` };
      const apply = (changes: string[]) =>
        request(server())
          .post(`/products/${pc.id}/linked/apply`)
          .set(auth)
          .send({ changes, targets: [{ tenantId: norte }] });
      const preview = (changes: string[]) =>
        request(server())
          .post(`/products/${pc.id}/linked/preview`)
          .set(auth)
          .send({ changes });
      return { centro, norte, person, pc, pn, group, apply, preview };
    }

    it('addVariant creates the linked variant with stock 0 in Norte; removeVariant removes it; archive / restore round-trip', async () => {
      const { centro, norte, pc, pn, group, apply } = await linkedPair(true);
      const key = randomUUID();
      const vc1 = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: pc.id,
          name: 'Chica',
          quantity: 3,
        },
      });
      const vn1 = await prisma.variant.create({
        data: { tenantId: norte, productId: pn.id, name: 'Chica', quantity: 4 },
      });
      await prisma.productVariantLink.createMany({
        data: [
          {
            groupId: group.id,
            variantLinkKey: key,
            tenantId: centro,
            variantId: vc1.id,
          },
          {
            groupId: group.id,
            variantLinkKey: key,
            tenantId: norte,
            variantId: vn1.id,
          },
        ],
      });
      const vc2 = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: pc.id,
          name: 'Grande',
          sku: 'PLA-GR',
          quantity: 5,
          minQuantity: 2,
        },
      });
      const list = await prisma.globalPriceList.create({
        data: { name: `Mayoreo ${randomUUID()}` },
      });
      priceListIds.push(list.id);
      const plc = await prisma.priceList.create({
        data: {
          tenantId: centro,
          productId: pc.id,
          globalPriceListId: list.id,
          priceCents: 0,
        },
      });
      await prisma.priceList.create({
        data: {
          tenantId: norte,
          productId: pn.id,
          globalPriceListId: list.id,
          priceCents: 0,
        },
      });
      await prisma.variantPrice.create({
        data: {
          tenantId: centro,
          variantId: vc2.id,
          priceListId: plc.id,
          priceCents: 900,
        },
      });

      // 1. addVariant: created in Norte, stock 0, price copied, linked.
      const added = await apply([`addVariant:${vc2.id}`]);
      expect(added.status).toBe(200);
      expect(added.body).toEqual({
        results: [
          {
            tenantId: norte,
            status: 'APPLIED',
            applied: [`addVariant:${vc2.id}`],
            excluded: [],
          },
        ],
      });
      const created = await prisma.variant.findFirstOrThrow({
        where: { tenantId: norte, productId: pn.id, name: 'Grande' },
        select: {
          id: true,
          sku: true,
          quantity: true,
          minQuantity: true,
          variantPrices: { select: { priceCents: true } },
        },
      });
      expect(created).toMatchObject({
        sku: 'PLA-GR',
        quantity: 0,
        minQuantity: 2,
        variantPrices: [{ priceCents: 900 }],
      });
      const links = await prisma.productVariantLink.findMany({
        where: { groupId: group.id, variantId: { in: [vc2.id, created.id] } },
        select: { variantLinkKey: true, tenantId: true, variantId: true },
      });
      expect(links).toHaveLength(2);
      expect(new Set(links.map((l) => l.variantLinkKey)).size).toBe(1);
      expect(links.map((l) => [l.tenantId, l.variantId]).sort()).toEqual(
        [
          [centro, vc2.id],
          [norte, created.id],
        ].sort(),
      );
      const newKey = links[0].variantLinkKey;
      // Stock never written in either branch.
      expect(
        await prisma.stockMovement.count({
          where: { productId: { in: [pc.id, pn.id] } },
        }),
      ).toBe(0);
      expect(
        await prisma.variant.findUniqueOrThrow({
          where: { id: vn1.id },
          select: { quantity: true },
        }),
      ).toEqual({ quantity: 4 });

      // 2. Again: already linked there.
      expect(resultOf(await apply([`addVariant:${vc2.id}`]))).toEqual({
        tenantId: norte,
        status: 'UNCHANGED',
        excluded: [],
      });

      // 3. The source deletes its variant, then removeVariant in Norte.
      await prisma.variant.delete({ where: { id: vc2.id } });
      const removed = await apply([`removeVariant:${newKey}`]);
      expect(resultOf(removed)).toEqual({
        tenantId: norte,
        status: 'APPLIED',
        applied: [`removeVariant:${newKey}`],
        excluded: [],
      });
      expect(
        await prisma.variant.findUnique({ where: { id: created.id } }),
      ).toBeNull();
      expect(
        await prisma.productVariantLink.count({
          where: { groupId: group.id, variantLinkKey: newKey },
        }),
      ).toBe(0);
      // The other linked variant stays.
      expect(
        await prisma.variant.findUnique({ where: { id: vn1.id } }),
      ).not.toBeNull();
      expect(resultOf(await apply([`removeVariant:${newKey}`]))).toEqual({
        tenantId: norte,
        status: 'UNCHANGED',
        excluded: [],
      });

      // 4. archiveProduct then restoreProduct.
      const archived = await apply(['archiveProduct']);
      expect(resultOf(archived).status).toBe('APPLIED');
      expect(
        await prisma.product.findUniqueOrThrow({
          where: { id: pn.id },
          select: { archivedAt: true },
        }),
      ).toEqual({ archivedAt: expect.any(Date) as Date });
      expect(resultOf(await apply(['archiveProduct'])).status).toBe(
        'UNCHANGED',
      );
      const restored = await apply(['restoreProduct']);
      expect(resultOf(restored).status).toBe('APPLIED');
      expect(
        await prisma.product.findUniqueOrThrow({
          where: { id: pn.id },
          select: { archivedAt: true },
        }),
      ).toEqual({ archivedAt: null });
      // The source was never archived.
      expect(
        await prisma.product.findUniqueOrThrow({
          where: { id: pc.id },
          select: { archivedAt: true },
        }),
      ).toEqual({ archivedAt: null });

      expect(
        (
          await prisma.productLinkEvent.findMany({
            where: { sourceTenantId: centro },
            orderBy: { createdAt: 'asc' },
            select: { status: true },
          })
        ).map((e) => e.status),
      ).toEqual([
        'APPLIED',
        'UNCHANGED',
        'APPLIED',
        'UNCHANGED',
        'APPLIED',
        'UNCHANGED',
        'APPLIED',
      ]);
    });

    it('T7: removeVariant of a variant with stock in Norte is refused (LINKED_VARIANT_HAS_STOCK), nothing written; addVariant without read:ProductCost in Centro leaves the cost out (COST_NOT_COPIED)', async () => {
      const { centro, norte, pc, pn, group, apply } = await linkedPair(true);
      const key = randomUUID();
      const vn = await prisma.variant.create({
        data: { tenantId: norte, productId: pn.id, name: 'Chica', quantity: 4 },
      });
      // Norte keeps a variant after the removal (addVariant needs one).
      await prisma.variant.create({
        data: { tenantId: norte, productId: pn.id, name: 'Mediana' },
      });
      // The source already deleted its variant; Norte's is still linked.
      await prisma.productVariantLink.create({
        data: {
          groupId: group.id,
          variantLinkKey: key,
          tenantId: norte,
          variantId: vn.id,
        },
      });

      const refused = await apply([`removeVariant:${key}`]);
      expect(refused.status).toBe(200);
      expect(resultOf(refused)).toMatchObject({
        tenantId: norte,
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'LINKED_VARIANT_HAS_STOCK',
      });
      expect(
        await prisma.variant.findUnique({
          where: { id: vn.id },
          select: { quantity: true },
        }),
      ).toEqual({ quantity: 4 });
      expect(
        await prisma.productVariantLink.count({
          where: { groupId: group.id, variantLinkKey: key },
        }),
      ).toBe(1);
      expect(
        await prisma.stockMovement.count({ where: { productId: pn.id } }),
      ).toBe(0);

      // Without stock the same key deletes it.
      await prisma.variant.update({
        where: { id: vn.id },
        data: { quantity: 0 },
      });
      expect(resultOf(await apply([`removeVariant:${key}`])).status).toBe(
        'APPLIED',
      );
      expect(await prisma.variant.findUnique({ where: { id: vn.id } })).toBe(
        null,
      );

      // The person reads products, not cost, in Centro.
      const vc = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: pc.id,
          name: 'Grande',
          purchaseNetCostCents: 300,
        },
      });
      expect(resultOf(await apply([`addVariant:${vc.id}`]))).toEqual({
        tenantId: norte,
        status: 'APPLIED',
        applied: [`addVariant:${vc.id}`],
        excluded: [],
        warnings: ['COST_NOT_COPIED'],
      });
      expect(
        await prisma.variant.findFirstOrThrow({
          where: { tenantId: norte, productId: pn.id, name: 'Grande' },
          select: { purchaseNetCostCents: true, quantity: true },
        }),
      ).toEqual({ purchaseNetCostCents: null, quantity: 0 });

      expect(
        (
          await prisma.productLinkEvent.findMany({
            where: { sourceTenantId: centro },
            orderBy: { createdAt: 'asc' },
            select: { status: true, reason: true },
          })
        ).map((e) => [e.status, e.reason]),
      ).toEqual([
        ['SKIPPED', 'VALIDATION'],
        ['APPLIED', null],
        ['APPLIED', null],
      ]);
    });

    it('images: replaced with NEW file rows of Norte, the old file deleted; a storage failure leaves Norte untouched', async () => {
      const { centro, norte, pc, pn, apply, preview } = await linkedPair(false);
      const fileOf = async (
        tenantId: string,
        storageKey: string,
        sizeBytes: number,
      ) => {
        bucket.set(storageKey, Buffer.from(storageKey).toString('base64'));
        return prisma.fileObject.create({
          data: {
            tenantId,
            storageKey,
            url: `https://bucket.test/${storageKey}`,
            mimeType: 'image/jpeg',
            sizeBytes,
          },
        });
      };
      const a = await fileOf(centro, `Product/${pc.id}/a.jpg`, 10);
      await prisma.productImage.createMany({
        data: [
          {
            tenantId: centro,
            productId: pc.id,
            fileId: a.id,
            url: a.url,
            isMain: true,
            sortOrder: 0,
          },
          {
            tenantId: centro,
            productId: pc.id,
            url: 'https://cdn.example/x.jpg',
            sortOrder: 1,
          },
        ],
      });
      const old = await fileOf(norte, `Product/${pn.id}/old.jpg`, 99);
      await prisma.productImage.create({
        data: {
          tenantId: norte,
          productId: pn.id,
          fileId: old.id,
          url: old.url,
          isMain: true,
        },
      });

      const first = await preview(['images']);
      expect(first.status).toBe(200);
      expect(imagesSame(first)).toBe(false);

      const applied = await apply(['images']);
      expect(applied.body).toEqual({
        results: [
          {
            tenantId: norte,
            status: 'APPLIED',
            applied: ['images'],
            excluded: [],
          },
        ],
      });
      const now = await prisma.productImage.findMany({
        where: { productId: pn.id },
        orderBy: { sortOrder: 'asc' },
        select: {
          tenantId: true,
          url: true,
          isMain: true,
          fileId: true,
          file: {
            select: { tenantId: true, storageKey: true, sizeBytes: true },
          },
        },
      });
      expect(now).toHaveLength(2);
      expect(now[0]).toMatchObject({
        tenantId: norte,
        isMain: true,
        file: { tenantId: norte, sizeBytes: 10 },
      });
      expect(now[0].fileId).not.toBe(a.id);
      expect(now[0].file!.storageKey).toMatch(new RegExp(`^Product/${pn.id}/`));
      expect(bucket.get(now[0].file!.storageKey)).toBe(
        bucket.get(a.storageKey),
      );
      expect(now[1]).toEqual({
        tenantId: norte,
        url: 'https://cdn.example/x.jpg',
        isMain: false,
        fileId: null,
        file: null,
      });
      // The replaced file is gone (row and object); the source is untouched.
      expect(
        await prisma.fileObject.findUnique({ where: { id: old.id } }),
      ).toBeNull();
      expect(bucket.has(old.storageKey)).toBe(false);
      expect(
        await prisma.productImage.count({ where: { productId: pc.id } }),
      ).toBe(2);
      expect(bucket.has(a.storageKey)).toBe(true);

      // Now equal: preview says so, apply is UNCHANGED and leaves no copy.
      const second = await preview(['images']);
      expect(imagesSame(second)).toBe(true);
      expect(resultOf(await apply(['images'])).status).toBe('UNCHANGED');
      expect(
        await prisma.fileObject.count({ where: { tenantId: norte } }),
      ).toBe(1);

      // A source image whose object is missing: nothing changes in Norte.
      const lost = await prisma.fileObject.create({
        data: {
          tenantId: centro,
          storageKey: `Product/${pc.id}/lost.jpg`,
          url: 'https://bucket.test/lost.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 5,
        },
      });
      await prisma.productImage.create({
        data: {
          tenantId: centro,
          productId: pc.id,
          fileId: lost.id,
          url: lost.url,
          sortOrder: 2,
        },
      });
      const failed = await apply(['images']);
      expect(resultOf(failed)).toMatchObject({
        tenantId: norte,
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'IMAGES_NOT_COPIED',
      });
      expect(
        await prisma.productImage.findMany({
          where: { productId: pn.id },
          orderBy: { sortOrder: 'asc' },
          select: { fileId: true },
        }),
      ).toEqual([{ fileId: now[0].fileId }, { fileId: null }]);
      expect(
        await prisma.fileObject.count({ where: { tenantId: norte } }),
      ).toBe(1);
    });

    it("T11 — addVariant after Norte's product was unlinked and another Norte product linked meanwhile → SKIPPED NOT_LINKED, nothing written", async () => {
      const { centro, norte, pc, pn, group, apply } = await linkedPair(true);
      const vc = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: pc.id,
          name: 'Grande',
          sku: 'RACE-GR',
        },
      });
      await prisma.variant.create({
        data: { tenantId: norte, productId: pn.id, name: 'Chica' },
      });
      const other = await prisma.product.create({
        data: { tenantId: norte, name: 'Otra playera', hasVariants: true },
      });
      // The race window: apply has read the group (pn is Norte's member);
      // before its Norte transaction, pn is unlinked and `other` linked.
      // (apply's only accessIn call is the Norte target's.)
      const authority = app.get(BranchAuthority);
      const spy = jest.spyOn(authority, 'accessIn');
      spy.mockImplementationOnce(
        async (userId: string, tenantId: string): Promise<BranchAccess> => {
          expect(tenantId).toBe(norte);
          await prisma.productLinkMember.delete({
            where: {
              tenantId_productId: { tenantId: norte, productId: pn.id },
            },
          });
          await prisma.productLinkMember.create({
            data: {
              groupId: group.id,
              tenantId: norte,
              productId: other.id,
              origin: 'LINK_EXISTING',
            },
          });
          spy.mockRestore();
          return authority.accessIn(userId, tenantId);
        },
      );
      try {
        const res = await apply([`addVariant:${vc.id}`]);
        expect(res.status).toBe(200);
        expect(resultOf(res)).toEqual({
          tenantId: norte,
          status: 'SKIPPED',
          reason: 'NOT_LINKED',
        });
      } finally {
        spy.mockRestore();
      }
      // Nothing written in the unlinked product, nor in the new member.
      expect(
        await prisma.variant.findMany({
          where: { tenantId: norte, productId: { in: [pn.id, other.id] } },
          select: { name: true },
        }),
      ).toEqual([{ name: 'Chica' }]);
      expect(
        await prisma.productVariantLink.count({ where: { groupId: group.id } }),
      ).toBe(0);
      expect(
        await prisma.productLinkEvent.findMany({
          where: { groupId: group.id, targetTenantId: norte, op: 'APPLY' },
          select: { status: true, reason: true },
        }),
      ).toEqual([{ status: 'SKIPPED', reason: 'NOT_LINKED' }]);
    });
  },
);
