/**
 * branch-analytics-summary / bas-1 — CASL registry check for the
 * `Analytics` subject (mirrors the `PaymentDetail` / `TenantCatalogSettings`
 * precedents).
 *
 * Guards that:
 *   - `Analytics` is in the `AppSubjects` union (otherwise
 *     `@RequirePermissions` decorators throw a TS error).
 *   - EXACTLY one row exists: `read:Analytics`.
 *   - `create` / `update` / `delete` / `batch_delete` / `manage` stay out.
 *   - Seed grants: superseded by owner decision D1 (audit wave 1,
 *     2026-12-05): the Manager gets `read:Analytics` («Resumen»); the
 *     Cashier still does not.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — Analytics (bas-1)', () => {
  const entries = () =>
    PERMISSION_REGISTRY.filter((p) => p.subject === 'Analytics');

  it("registers 'Analytics' as an application subject", () => {
    const subject: AppSubjects = 'Analytics';
    expect(subject).toBe('Analytics');
  });

  it('registers exactly the single read action', () => {
    expect(entries().map((p) => p.action)).toEqual(['read']);
  });

  it('carries a non-empty English description', () => {
    const analyticsEntries = entries();
    expect(analyticsEntries).toHaveLength(1);
    expect(analyticsEntries[0].description).toBe(
      'View tenant sales analytics summaries',
    );
  });

  it('does NOT register create / update / delete / batch_delete / manage', () => {
    const actions = entries().map((p) => p.action);
    for (const forbidden of [
      'create',
      'update',
      'delete',
      'batch_delete',
      'manage',
    ]) {
      expect(actions).not.toContain(forbidden);
    }
  });

  it('D1 — is granted to the seeded Manager only, never to the Cashier', () => {
    const seedSource = readFileSync(
      join(__dirname, '..', '..', '..', '..', 'prisma', 'seed.ts'),
      'utf8',
    );
    const block = (name: string) => {
      const start = seedSource.indexOf(
        `const ${name}: SeedPermissionKey[] = [`,
      );
      expect(start).toBeGreaterThanOrEqual(0);
      return seedSource.slice(start, seedSource.indexOf('];', start));
    };

    expect(block('managerPermissionKeys')).toContain(
      "permissionKey('Analytics', 'read')",
    );
    expect(block('cashierPermissionKeys')).not.toMatch(
      /permissionKey\(\s*'Analytics'/,
    );
  });
});
