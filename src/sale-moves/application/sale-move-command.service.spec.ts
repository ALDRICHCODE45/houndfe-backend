/**
 * move-sale / T2 (doc 79 §4) — the HTTP edge of the move: Idempotency-Key
 * and reason are checked before any transaction; rule errors keep their
 * status and code; deadlocks, serialization failures and lock / transaction
 * timeouts become 409 CONCURRENT_UPDATE_CONFLICT. (The move itself runs
 * against PostgreSQL in sale-moves-commit.integration.spec.ts.)
 */
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { MoveRuleError, type MoveRequest } from '../domain/move-command';
import { SaleMoveCommand } from './sale-move-command.service';

const body: MoveRequest = {
  targetTenantId: 'norte',
  targetCashSessionId: 'cs',
  reason: 'Se registró por error',
  token: 't',
};

function setup(failure?: unknown) {
  const transaction = jest.fn(() =>
    failure === undefined
      ? Promise.resolve({ ok: true })
      : Promise.reject(failure as Error),
  );
  const command = new SaleMoveCommand(
    { transaction } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const run = (
    over: Partial<{ key: string | undefined; reason: string }> = {},
  ) =>
    command.move({
      userId: 'ana',
      originTenantId: 'centro',
      saleId: 'sale-1',
      idempotencyKey: 'key' in over ? over.key : 'k-1',
      body: {
        ...body,
        ...(over.reason !== undefined ? { reason: over.reason } : {}),
      },
    });
  return { run, transaction };
}

const statusAndCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    const http = error as HttpException;
    return [http.getStatus(), (http.getResponse() as { code: string }).code];
  }
  return null;
};

describe('SaleMoveCommand — edge', () => {
  it('requires an Idempotency-Key (≤ 200) and a 3–500 reason before any transaction', async () => {
    const { run, transaction } = setup();
    expect(await statusAndCode(run({ key: undefined }))).toEqual([
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
    ]);
    expect(await statusAndCode(run({ key: '  ' }))).toEqual([
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
    ]);
    expect(await statusAndCode(run({ key: 'x'.repeat(201) }))).toEqual([
      400,
      'IDEMPOTENCY_KEY_TOO_LONG',
    ]);
    expect(await statusAndCode(run({ reason: ' a ' }))).toEqual([
      400,
      'INVALID_ARGUMENT',
    ]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('a rule error keeps its status, code and details', async () => {
    const { run } = setup(
      new MoveRuleError(409, 'CONFLICT', 'changed', { changed: ['STOCK'] }),
    );
    const error = (await run().catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toEqual({
      statusCode: 409,
      error: 'CONFLICT',
      code: 'CONFLICT',
      message: 'changed',
      changed: ['STOCK'],
    });
  });

  it.each([
    ['a deadlock', new Error('ERROR: deadlock detected (40P01)')],
    [
      'a serialization failure',
      new Error('could not serialize access (40001)'),
    ],
    [
      'a lock timeout',
      new Error('canceling statement due to lock timeout (55P03)'),
    ],
    [
      'an expired interactive transaction',
      new Prisma.PrismaClientKnownRequestError('Transaction already closed', {
        code: 'P2028',
        clientVersion: 'x',
      }),
    ],
    [
      'a write conflict',
      new Prisma.PrismaClientKnownRequestError('conflict', {
        code: 'P2034',
        clientVersion: 'x',
      }),
    ],
    [
      'a connection pool timeout (verify L1)',
      new Prisma.PrismaClientKnownRequestError(
        'Timed out fetching a new connection',
        {
          code: 'P2024',
          clientVersion: 'x',
        },
      ),
    ],
    [
      'a concurrent record of the same sale',
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { modelName: 'SaleMove', target: ['originSaleId'] },
      }),
    ],
  ])('%s → 409 CONCURRENT_UPDATE_CONFLICT', async (_case, failure) => {
    const { run } = setup(failure);
    expect(await statusAndCode(run())).toEqual([
      409,
      'CONCURRENT_UPDATE_CONFLICT',
    ]);
  });

  it.each([
    [
      'the field list',
      { modelName: 'SaleMove', target: ['originTenantId', 'idempotencyKey'] },
    ],
    [
      'the index name',
      { target: 'sale_moves_originTenantId_idempotencyKey_key' },
    ],
  ])(
    'verify L2 — the same Idempotency-Key recorded at once for another sale (P2002 on %s) → 409 IDEMPOTENCY_KEY_REUSED',
    async (_case, meta) => {
      const { run } = setup(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'x',
          meta,
        }),
      );
      expect(await statusAndCode(run())).toEqual([
        409,
        'IDEMPOTENCY_KEY_REUSED',
      ]);
    },
  );

  it('anything else is not disguised', async () => {
    const boom = new Error('boom');
    const { run } = setup(boom);
    await expect(run()).rejects.toBe(boom);
  });
});
