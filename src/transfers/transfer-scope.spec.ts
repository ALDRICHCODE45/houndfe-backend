/**
 * branch-transfers / T1 (S1) — the cross-tenant transfer tables are NOT in
 * TENANT_SCOPED_MODELS, so nothing injects `tenantId` for them. This guard
 * fails if any production file other than transfer-scope.ts reaches the
 * models or tables directly (every access must use the source-OR-destination
 * helper). The isolation behaviour itself is proven over HTTP by
 * transfers.integration.spec.ts (third sucursal → 404).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TENANT_SCOPED_MODELS } from '../shared/tenant/tenant-scoped-models.constant';
import { listedTo, sideOf, visibleTo } from './transfer-scope';

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [full]
      : [];
  });
}

describe('transfer-scope — single access path (S1)', () => {
  const root = path.join(process.cwd(), 'src');
  const direct =
    /\.(branchTransfer|branchTransferLine)\.|"branch_transfers"|"branch_transfer_lines"/;

  it('only transfer-scope.ts touches branch_transfers / branch_transfer_lines', () => {
    const offenders = sources(root)
      .filter((file) => direct.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file));
    expect(offenders).toEqual([path.join('transfers', 'transfer-scope.ts')]);
  });

  it('the models stay out of the tenant injection allowlist', () => {
    expect(TENANT_SCOPED_MODELS.has('BranchTransfer')).toBe(false);
    expect(TENANT_SCOPED_MODELS.has('BranchTransferLine')).toBe(false);
  });

  it('visibility: source always, destination only once sent', () => {
    expect(visibleTo('t-a')).toEqual({
      OR: [
        { sourceTenantId: 't-a' },
        { destTenantId: 't-a', sentAt: { not: null } },
      ],
    });
    expect(listedTo('t-a', 'sent')).toEqual({ sourceTenantId: 't-a' });
    expect(listedTo('t-a', 'incoming')).toEqual({
      destTenantId: 't-a',
      sentAt: { not: null },
    });
    expect(listedTo('t-a', 'all')).toEqual(visibleTo('t-a'));
  });

  it('sideOf names the viewer side', () => {
    const row = { sourceTenantId: 't-a', destTenantId: 't-b' };
    expect(sideOf(row, 't-a')).toBe('SOURCE');
    expect(sideOf(row, 't-b')).toBe('DESTINATION');
  });
});
