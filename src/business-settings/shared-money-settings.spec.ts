/**
 * linked-customers / T12 (S6, doc 76 §9.4, §9.6) — the switches as the money
 * paths read them: a missing row = both off, and one read per request (CLS
 * cache) so a charge sees ONE value from its first lock to its decision.
 */
import type { ClsService } from 'nestjs-cls';
import type { PrismaService } from '../shared/prisma/prisma.service';
import {
  SharedMoneySettings,
  type RawSqlClient,
} from './shared-money-settings';

function fakeCls(active = true) {
  const store = new Map<unknown, unknown>();
  return {
    isActive: () => active,
    get: (key: unknown) => store.get(key),
    set: (key: unknown, value: unknown) => store.set(key, value),
  } as unknown as ClsService;
}

const client = (rows: unknown[]) =>
  ({
    $queryRaw: jest.fn(() => Promise.resolve(rows)),
  }) as unknown as RawSqlClient & { $queryRaw: jest.Mock };

describe('SharedMoneySettings.read', () => {
  it('reads the one row through the given client (the caller transaction)', async () => {
    const root = client([]);
    const tx = client([{ sharedStoreCredit: true, sharedCredit: true }]);
    const settings = new SharedMoneySettings(
      root as unknown as PrismaService,
      fakeCls(),
    );
    await expect(settings.read(tx)).resolves.toEqual({
      sharedStoreCredit: true,
      sharedCredit: true,
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(root.$queryRaw).not.toHaveBeenCalled();
  });

  it('a missing row reads as both off', async () => {
    const settings = new SharedMoneySettings(
      client([]) as unknown as PrismaService,
      fakeCls(),
    );
    await expect(settings.read()).resolves.toEqual({
      sharedStoreCredit: false,
      sharedCredit: false,
    });
  });

  it('caches the value for the rest of the request (CLS)', async () => {
    const root = client([{ sharedStoreCredit: false, sharedCredit: true }]);
    const settings = new SharedMoneySettings(
      root as unknown as PrismaService,
      fakeCls(),
    );
    await settings.read();
    root.$queryRaw.mockResolvedValue([
      { sharedStoreCredit: false, sharedCredit: false },
    ]);
    await expect(settings.read()).resolves.toEqual({
      sharedStoreCredit: false,
      sharedCredit: true,
    });
    expect(root.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('without an active CLS context (jobs, direct calls) it reads every time', async () => {
    const root = client([{ sharedStoreCredit: false, sharedCredit: true }]);
    const settings = new SharedMoneySettings(
      root as unknown as PrismaService,
      fakeCls(false),
    );
    await settings.read();
    await settings.read();
    expect(root.$queryRaw).toHaveBeenCalledTimes(2);
  });
});
