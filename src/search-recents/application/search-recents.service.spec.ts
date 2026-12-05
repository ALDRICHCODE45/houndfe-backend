import { createMongoAbility } from '@casl/ability';
import { BadRequestException } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { SearchRecentRow } from '../domain/search-recent';
import type { SearchRecentsRepository } from '../infrastructure/search-recents.repository';
import { SearchRecentsService } from './search-recents.service';

const abilityWith = (subjects: string[]): AppAbility =>
  createMongoAbility(
    subjects.map((subject) => ({ action: 'read', subject })),
  ) as unknown as AppAbility;

const at = new Date('2026-12-05T10:00:00.000Z');
const row = (
  kind: SearchRecentRow['kind'],
  refId: string | null,
  label = kind,
): SearchRecentRow => ({ kind, refId, label, at });

function world(rows: SearchRecentRow[] = []) {
  const repository = {
    list: jest.fn().mockResolvedValue(rows),
    record: jest.fn((_t: string, _u: string, r: { kind: string }) =>
      Promise.resolve({ ...r, at }),
    ),
    clear: jest.fn().mockResolvedValue(0),
    existing: jest.fn((_t: string, _k: string, ids: string[]) =>
      Promise.resolve(new Set(ids.filter((id) => !id.startsWith('gone')))),
    ),
  };
  const tenantPrisma = { getTenantId: () => 't1' };
  const service = new SearchRecentsService(
    tenantPrisma as unknown as TenantPrismaService,
    repository as unknown as SearchRecentsRepository,
  );
  return { service, repository };
}

describe('SearchRecentsService', () => {
  it('list: keeps query/page, drops unreadable kinds and deleted refs', async () => {
    const w = world([
      row('query', null, 'croqueta'),
      row('product', 'p1'),
      row('product', 'gone-p2'),
      row('customer', 'c1'),
      row('sale', 's1'),
      row('page', '/ventas', 'Ventas'),
    ]);
    const res = await w.service.list('u1', abilityWith(['Product', 'Sale']));
    expect(res.map((r) => [r.kind, r.refId])).toEqual([
      ['query', undefined],
      ['product', 'p1'],
      ['sale', 's1'],
      ['page', '/ventas'],
    ]);
    expect(w.repository.list).toHaveBeenCalledWith('t1', 'u1', 20);
    // One batched check per readable kind present; none for customers.
    expect(w.repository.existing).toHaveBeenCalledTimes(2);
    expect(w.repository.existing).toHaveBeenCalledWith('t1', 'product', [
      'p1',
      'gone-p2',
    ]);
    expect(w.repository.existing).not.toHaveBeenCalledWith(
      't1',
      'customer',
      expect.anything(),
    );
  });

  it('record: normalizes and returns the wire view', async () => {
    const w = world();
    const res = await w.service.record('u1', {
      kind: 'query',
      label: '  Croqueta  ',
    });
    expect(w.repository.record).toHaveBeenCalledWith('t1', 'u1', {
      kind: 'query',
      refId: null,
      label: 'Croqueta',
      dedupeKey: 'croqueta',
    });
    expect(res).toEqual({
      kind: 'query',
      label: 'Croqueta',
      at: at.toISOString(),
    });
  });

  it('record: a per-kind rule violation is a 400 and writes nothing', async () => {
    const w = world();
    await expect(
      w.service.record('u1', { kind: 'product', label: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(w.repository.record).not.toHaveBeenCalled();
  });

  it('clear: only the caller in the current tenant', async () => {
    const w = world();
    await w.service.clear('u1');
    expect(w.repository.clear).toHaveBeenCalledWith('t1', 'u1');
  });
});
