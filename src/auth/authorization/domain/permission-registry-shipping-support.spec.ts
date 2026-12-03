/**
 * shipping-support-policy / T1 (S2; contract §2, owner D4 «nada por rol, todo
 * por permiso») — CASL registry rows for the shipping support policy.
 *
 *   read:ShippingSupport    active policy, versions, preview
 *   manage:ShippingSupport  publish a new version (CASL wildcard ⇒ read too)
 *
 * No role default: only Admin through `manage:all`; the owner assigns them.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — ShippingSupport (shipping-support-policy T1)', () => {
  const rows = () =>
    PERMISSION_REGISTRY.filter((p) => p.subject === 'ShippingSupport');

  it("registers 'ShippingSupport' as an application subject", () => {
    const subject: AppSubjects = 'ShippingSupport';
    expect(subject).toBe('ShippingSupport');
  });

  it('registers exactly read and manage', () => {
    expect(rows().map((row) => row.action)).toEqual(['read', 'manage']);
  });

  it('describes both permissions', () => {
    for (const row of rows()) {
      expect(row.description.trim().length).toBeGreaterThan(0);
    }
  });

  it('has no duplicate subject/action pair in the whole registry', () => {
    const keys = PERMISSION_REGISTRY.map((p) => `${p.action}:${p.subject}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('prisma/seed.ts — no ShippingSupport role default (owner D4)', () => {
  const seedText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'seed.ts'),
    'utf8',
  );

  it('grants ShippingSupport to no seeded role', () => {
    expect(seedText).toContain('managerPermissionKeys');
    expect(seedText).not.toMatch(/permissionKey\('ShippingSupport'/);
  });
});
