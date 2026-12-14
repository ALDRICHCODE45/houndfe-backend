/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura») — `linkedStoreCredit`
 * of a customer: only with `sharedStoreCredit` on and a real group (≥ 2
 * members with a customer row); every member's balance with its sucursal
 * NAME only; the current sucursal first; one statement for many customers.
 */
import type { SharedMoneySettings } from '../../business-settings/shared-money-settings';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import {
  LinkedStoreCreditReader,
  toLinkedStoreCreditBlocks,
  type LinkedStoreCreditRow,
} from './linked-store-credit.reader';

const row = (
  of: string,
  tenantId: string,
  name: string,
  customerId: string,
  balance: number | bigint,
): LinkedStoreCreditRow => ({ of, tenantId, name, customerId, balance });

describe('toLinkedStoreCreditBlocks', () => {
  it('sums every member and puts the current sucursal first, the others by name', () => {
    const blocks = toLinkedStoreCreditBlocks('t-norte', [
      row('c-n', 't-sur', 'Sur', 'c-s', 500),
      row('c-n', 't-centro', 'Centro', 'c-c', 20000),
      row('c-n', 't-norte', 'Norte', 'c-n', 10000),
    ]);
    expect(blocks.get('c-n')).toEqual({
      totalAvailableCents: 30500,
      branches: [
        {
          tenantId: 't-norte',
          name: 'Norte',
          balanceCents: 10000,
          current: true,
        },
        {
          tenantId: 't-centro',
          name: 'Centro',
          balanceCents: 20000,
          current: false,
        },
        { tenantId: 't-sur', name: 'Sur', balanceCents: 500, current: false },
      ],
    });
  });

  it('never exposes the other customers ids (only tenantId, name, balance, current)', () => {
    const blocks = toLinkedStoreCreditBlocks('t-norte', [
      row('c-n', 't-norte', 'Norte', 'c-n', 0),
      row('c-n', 't-centro', 'Centro', 'c-c', BigInt(700)),
    ]);
    const block = blocks.get('c-n')!;
    expect(block.totalAvailableCents).toBe(700);
    for (const branch of block.branches) {
      expect(Object.keys(branch).sort()).toEqual([
        'balanceCents',
        'current',
        'name',
        'tenantId',
      ]);
    }
    expect(JSON.stringify(block)).not.toContain('c-c');
  });

  it('no block for a single member (group whose other customer was deleted) or a group without the current row', () => {
    const blocks = toLinkedStoreCreditBlocks('t-norte', [
      row('c-alone', 't-norte', 'Norte', 'c-alone', 900),
      row('c-x', 't-centro', 'Centro', 'c-c', 100),
      row('c-x', 't-sur', 'Sur', 'c-s', 100),
    ]);
    expect(blocks.has('c-alone')).toBe(false);
    expect(blocks.has('c-x')).toBe(false);
  });

  it('groups many customers independently', () => {
    const blocks = toLinkedStoreCreditBlocks('t-norte', [
      row('c-1', 't-norte', 'Norte', 'c-1', 1),
      row('c-1', 't-centro', 'Centro', 'c-1c', 2),
      row('c-2', 't-norte', 'Norte', 'c-2', 10),
      row('c-2', 't-sur', 'Sur', 'c-2s', 20),
    ]);
    expect(blocks.get('c-1')!.totalAvailableCents).toBe(3);
    expect(blocks.get('c-2')!.totalAvailableCents).toBe(30);
  });
});

describe('LinkedStoreCreditReader', () => {
  function harness(sharedStoreCredit: boolean, rows: LinkedStoreCreditRow[]) {
    const settings = {
      read: jest.fn(() =>
        Promise.resolve({ sharedStoreCredit, sharedCredit: false }),
      ),
    };
    const queryRaw = jest.fn(() => Promise.resolve(rows));
    const prisma = { $queryRaw: queryRaw };
    const reader = new LinkedStoreCreditReader(
      settings as unknown as SharedMoneySettings,
      prisma as unknown as PrismaService,
    );
    return { reader, settings, queryRaw };
  }

  const pair = [
    row('c-n', 't-norte', 'Norte', 'c-n', 100),
    row('c-n', 't-centro', 'Centro', 'c-c', 200),
  ];

  it('switch off → no block, no member read', async () => {
    const { reader, queryRaw } = harness(false, pair);
    await expect(reader.read('t-norte', 'c-n')).resolves.toBeNull();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('switch on + real group → block; reads through the given client (transaction)', async () => {
    const { reader, queryRaw, settings } = harness(true, []);
    const tx = { $queryRaw: jest.fn(() => Promise.resolve(pair)) };
    await expect(reader.read('t-norte', 'c-n', tx)).resolves.toEqual({
      totalAvailableCents: 300,
      branches: [
        {
          tenantId: 't-norte',
          name: 'Norte',
          balanceCents: 100,
          current: true,
        },
        {
          tenantId: 't-centro',
          name: 'Centro',
          balanceCents: 200,
          current: false,
        },
      ],
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(settings.read).toHaveBeenCalledWith(tx);
  });

  it('the statement names the session sucursal and matches each member row by (id, tenantId)', async () => {
    const { reader, queryRaw } = harness(true, pair);
    await reader.readMany('t-norte', ['c-n', 'c-n', 'c-2']);
    const sql = (
      queryRaw.mock.calls[0] as unknown as [
        { strings: string[]; values: unknown[] },
      ]
    )[0];
    const text = sql.strings.join('?');
    expect(text).toMatch(/m1\."tenantId" = \?/);
    expect(text).toMatch(
      /c\."id" = m2\."customerId" AND c\."tenantId" = m2\."tenantId"/,
    );
    expect(sql.values).toEqual(['t-norte', ['c-n', 'c-2']]);
  });

  it('no customers → empty map without reading', async () => {
    const { reader, queryRaw, settings } = harness(true, pair);
    expect((await reader.readMany('t-norte', [])).size).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(settings.read).not.toHaveBeenCalled();
  });
});
