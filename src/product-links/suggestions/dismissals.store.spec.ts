/**
 * linked-products / T12 (S14, doc 75 §8.1) — DISMISS / UNDISMISS audit rows:
 * source = the session branch's product of the pair, target = the other
 * side's product; `fields` keeps the canonical pair (T9 meaning).
 */
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { DismissalsStore } from './dismissals.store';

function setup() {
  const events: Array<Record<string, unknown>> = [];
  const tx = {
    productLinkDismissal: {
      create: jest.fn(() => Promise.resolve({ id: 'd-1' })),
      deleteMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
    productLinkEvent: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        events.push(data);
        return Promise.resolve({});
      }),
    },
  };
  const prisma = {
    productLinkDismissal: { findFirst: jest.fn(() => Promise.resolve(null)) },
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return {
    store: new DismissalsStore(prisma as unknown as PrismaService),
    events,
  };
}

const pair = {
  tenantAId: 'A',
  productAId: 'pa',
  tenantBId: 'B',
  productBId: 'pb',
};

const expected = (
  op: string,
  status: string,
  session: 'A' | 'B',
): Record<string, unknown> => ({
  groupId: null,
  actorId: 'u',
  sourceTenantId: session,
  targetTenantId: session === 'A' ? 'B' : 'A',
  sourceProductId: session === 'A' ? 'pa' : 'pb',
  targetProductId: session === 'A' ? 'pb' : 'pa',
  op,
  fields: ['pa', 'pb'],
  excludedKeys: [],
  warnings: [],
  status,
  reason: null,
  code: null,
});

describe('DismissalsStore events (T12)', () => {
  it.each(['A', 'B'] as const)(
    'DISMISS from branch %s: source = its product, target = the other',
    async (session) => {
      const { store, events } = setup();
      await store.dismiss(pair, { actorId: 'u', sessionTenantId: session });
      expect(events).toEqual([expected('DISMISS', 'DISMISSED', session)]);
    },
  );

  it.each(['A', 'B'] as const)(
    'UNDISMISS from branch %s: same sides',
    async (session) => {
      const { store, events } = setup();
      await store.undo(
        { id: 'd-1', ...pair },
        { actorId: 'u', sessionTenantId: session },
      );
      expect(events).toEqual([expected('UNDISMISS', 'UNDISMISSED', session)]);
    },
  );
});
