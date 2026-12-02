/**
 * pos-orders-shipping / T1 (S8, contract §10.7) — CASL registry rows for the
 * carrier shipments of POS orders and the shipping-charge adjustment.
 *
 *   read:Shipment          providers status, locations, shipment reads
 *   create:Shipment        buy a label, request a pickup
 *   delete:Shipment        cancel a label (CASL has no `cancel` verb)
 *   manage:Shipment        reconcile PURCHASE_UNKNOWN (CASL wildcard)
 *   update:ShippingCharge  adjust the shipping charge / package override
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — Shipment and ShippingCharge (pos-orders T1)', () => {
  const rowsOf = (subject: AppSubjects) =>
    PERMISSION_REGISTRY.filter((p) => p.subject === subject);

  it("registers 'Shipment' and 'ShippingCharge' as application subjects", () => {
    const shipment: AppSubjects = 'Shipment';
    const charge: AppSubjects = 'ShippingCharge';
    expect([shipment, charge]).toEqual(['Shipment', 'ShippingCharge']);
  });

  it('registers exactly read, create, delete and manage on Shipment', () => {
    expect(rowsOf('Shipment').map((row) => row.action)).toEqual([
      'read',
      'create',
      'delete',
      'manage',
    ]);
  });

  it('registers exactly update on ShippingCharge', () => {
    expect(rowsOf('ShippingCharge').map((row) => row.action)).toEqual([
      'update',
    ]);
  });

  it('describes every new permission', () => {
    for (const row of [...rowsOf('Shipment'), ...rowsOf('ShippingCharge')]) {
      expect(row.description.trim().length).toBeGreaterThan(0);
    }
  });

  it('has no duplicate subject/action pair in the whole registry', () => {
    const keys = PERMISSION_REGISTRY.map((p) => `${p.action}:${p.subject}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

/**
 * Seed grants (contract §10.7), pinned from the `prisma/seed.ts` source text
 * like the ShippingSettings / Backorder specs (importing the seed would run it).
 */
describe('prisma/seed.ts — Shipment / ShippingCharge role grants (pos-orders T1)', () => {
  const seedText = fs.readFileSync(
    path.join(process.cwd(), 'prisma', 'seed.ts'),
    'utf8',
  );
  const keysOf = (arrayName: string): string[] => {
    const prefix = `const ${arrayName}: SeedPermissionKey[] = [`;
    const start = seedText.indexOf(prefix);
    expect(start).toBeGreaterThan(-1);
    const body = seedText.slice(
      start + prefix.length,
      seedText.indexOf('];', start),
    );
    return [...body.matchAll(/permissionKey\('([^']+)', '([^']+)'\)/g)].map(
      (m) => `${m[1]}:${m[2]}`,
    );
  };
  const manager = keysOf('managerPermissionKeys');
  const cashier = keysOf('cashierPermissionKeys');

  it('extracts non-empty grant lists (anti-vacuous guard)', () => {
    expect(manager).toContain('Product:read');
    expect(cashier).toContain('Sale:create');
  });

  it('grants Manager every Shipment action and update:ShippingCharge', () => {
    for (const key of [
      'Shipment:read',
      'Shipment:create',
      'Shipment:delete',
      'Shipment:manage',
      'ShippingCharge:update',
    ]) {
      expect(manager).toContain(key);
    }
  });

  it('grants Cashier only read + create on Shipment and nothing on ShippingCharge', () => {
    expect(cashier.filter((k) => k.startsWith('Shipment:')).sort()).toEqual([
      'Shipment:create',
      'Shipment:read',
    ]);
    expect(cashier.filter((k) => k.startsWith('ShippingCharge:'))).toEqual([]);
  });
});
