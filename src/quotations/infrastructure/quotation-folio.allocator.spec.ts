/**
 * global-search T1 (S5) — quotation folio allocator (mock client).
 *
 * The allocator issues ONE atomic `INSERT … ON CONFLICT ("tenantId",
 * "period") DO UPDATE SET "lastNumber" = "lastNumber" + 1 RETURNING`
 * against `quotation_folio_counters`, so the sequence is keyed by tenant
 * AND month. The race safety itself is proven over real PostgreSQL in
 * `prisma-quotation.folio.integration.spec.ts`.
 */
import { allocateQuotationFolio } from './quotation-folio.allocator';

type RawCall = { sql: string; values: unknown[] };

function fakeClient(lastNumbers: number[]) {
  const calls: RawCall[] = [];
  const client = {
    $queryRaw: jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join('?'), values });
        const next = lastNumbers.shift();
        return Promise.resolve(
          next === undefined ? [] : [{ lastNumber: next }],
        );
      },
    ),
  };
  return { client, calls };
}

describe('allocateQuotationFolio', () => {
  it('upserts the (tenant, UTC month) counter atomically and formats the folio', async () => {
    const { client, calls } = fakeClient([45]);

    const folio = await allocateQuotationFolio(
      client,
      'tenant-a',
      new Date('2026-12-04T18:00:00.000Z'),
    );

    expect(folio).toBe('C-202612-000045');
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('quotation_folio_counters');
    expect(calls[0].sql).toMatch(/ON CONFLICT\s*\("tenantId",\s*"period"\)/);
    expect(calls[0].sql).toContain('"lastNumber" + 1');
    expect(calls[0].sql).toContain('RETURNING');
    expect(calls[0].values).toEqual(
      expect.arrayContaining(['tenant-a', '202612']),
    );
  });

  it('keys the sequence per tenant: each tenant binds its own counter row', async () => {
    const { client, calls } = fakeClient([1, 1]);
    const at = new Date('2026-12-04T18:00:00.000Z');

    const a = await allocateQuotationFolio(client, 'tenant-a', at);
    const b = await allocateQuotationFolio(client, 'tenant-b', at);

    expect(a).toBe('C-202612-000001');
    expect(b).toBe('C-202612-000001');
    expect(calls[0].values).toContain('tenant-a');
    expect(calls[0].values).not.toContain('tenant-b');
    expect(calls[1].values).toContain('tenant-b');
    expect(calls[1].values).not.toContain('tenant-a');
  });

  it('starts a new period on month rollover', async () => {
    const { client, calls } = fakeClient([310, 1]);

    const december = await allocateQuotationFolio(
      client,
      'tenant-a',
      new Date('2026-12-31T23:59:59.999Z'),
    );
    const january = await allocateQuotationFolio(
      client,
      'tenant-a',
      new Date('2027-01-01T00:00:00.000Z'),
    );

    expect(december).toBe('C-202612-000310');
    expect(january).toBe('C-202701-000001');
    expect(calls[0].values).toContain('202612');
    expect(calls[1].values).toContain('202701');
  });

  it('fails loudly when the upsert returns no row', async () => {
    const { client } = fakeClient([]);

    await expect(
      allocateQuotationFolio(client, 'tenant-a', new Date()),
    ).rejects.toThrow(/QUOTATION_FOLIO_ALLOCATION_FAILED/);
  });
});
