/* eslint-disable @typescript-eslint/no-unsafe-assignment -- Jest asymmetric matchers are typed `any`. */
/**
 * linked-customers / T12 (S6, doc 76 §9.4) — the store of the one business
 * settings row: the update locks the row, writes the flags and ONE audit row
 * (who, when, before, after) in the same transaction; a PUT that changes
 * nothing writes nothing.
 */
import type { PrismaService } from '../shared/prisma/prisma.service';
import { BusinessSettingsStore } from './business-settings.store';

const NOW = new Date('2026-12-12T10:00:00.000Z');

function harness(locked: {
  sharedStoreCredit: boolean;
  sharedCredit: boolean;
}) {
  const statements: string[] = [];
  const updates: unknown[] = [];
  const events: unknown[] = [];
  const tx = {
    $executeRaw: jest.fn((strings: TemplateStringsArray) => {
      statements.push(strings.join('?').replace(/\s+/g, ' ').trim());
      return Promise.resolve(1);
    }),
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      statements.push(strings.join('?').replace(/\s+/g, ' ').trim());
      return Promise.resolve([locked]);
    }),
    businessSettings: {
      update: jest.fn((args: { data: Record<string, unknown> }) => {
        updates.push(args);
        return Promise.resolve({
          ...locked,
          ...args.data,
          updatedAt: NOW,
          updatedBy: { id: 'u-1', name: 'Dueña' },
        });
      }),
      findUnique: jest.fn(() =>
        Promise.resolve({
          ...locked,
          updatedAt: NOW,
          updatedBy: null,
        }),
      ),
    },
    businessSettingsEvent: {
      create: jest.fn((args: unknown) => {
        events.push(args);
        return Promise.resolve({});
      }),
    },
  };
  const prisma = {
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const store = new BusinessSettingsStore(prisma as unknown as PrismaService);
  return { store, statements, updates, events, tx };
}

describe('BusinessSettingsStore.update', () => {
  it('ensures the row, locks it FOR UPDATE, writes the flags and one audit row with before / after', async () => {
    const h = harness({ sharedStoreCredit: false, sharedCredit: false });
    const result = await h.store.update({
      actorId: 'u-1',
      patch: { sharedCredit: true },
    });
    expect(h.statements[0]).toMatch(
      /^INSERT INTO "business_settings" \("id"\) VALUES \('default'\) ON CONFLICT \("id"\) DO NOTHING$/,
    );
    expect(h.statements[1]).toMatch(
      /FROM "business_settings" WHERE "id" = 'default' FOR UPDATE$/,
    );
    expect(h.updates).toEqual([
      expect.objectContaining({
        where: { id: 'default' },
        data: expect.objectContaining({
          sharedStoreCredit: false,
          sharedCredit: true,
          updatedById: 'u-1',
          updatedAt: expect.any(Date),
        }),
      }),
    ]);
    expect(h.events).toEqual([
      {
        data: {
          key: 'linked-customers',
          actorId: 'u-1',
          before: { sharedStoreCredit: false, sharedCredit: false },
          after: { sharedStoreCredit: false, sharedCredit: true },
        },
      },
    ]);
    expect(result).toEqual({
      sharedStoreCredit: false,
      sharedCredit: true,
      updatedAt: NOW,
      updatedBy: { userId: 'u-1', name: 'Dueña' },
    });
  });

  it('a PUT that changes nothing writes neither the row nor an audit row', async () => {
    const h = harness({ sharedStoreCredit: true, sharedCredit: false });
    const result = await h.store.update({
      actorId: 'u-1',
      patch: { sharedStoreCredit: true, sharedCredit: false },
    });
    expect(h.updates).toEqual([]);
    expect(h.events).toEqual([]);
    expect(result).toMatchObject({
      sharedStoreCredit: true,
      sharedCredit: false,
    });
  });
});
