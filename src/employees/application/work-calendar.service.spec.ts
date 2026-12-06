import { WorkCalendarService } from './work-calendar.service';
import { WorkCalendarInvalidError } from '../domain/errors/work-calendar-invalid.error';

// audit-decisions-r2 / T6 (S8) — per-sucursal work calendar settings.
function makeService(tenantId = 'tenant-1') {
  const rows = new Map<string, any>();
  const findUnique = jest.fn(async ({ where }: any) =>
    rows.has(where.tenantId) ? { ...rows.get(where.tenantId) } : null,
  );
  const upsert = jest.fn(async ({ where, create, update }: any) => {
    const now = new Date('2026-12-06T18:00:00.000Z');
    const prev = rows.get(where.tenantId);
    const row = prev
      ? { ...prev, ...update, updatedAt: now }
      : { ...create, createdAt: now, updatedAt: now };
    rows.set(where.tenantId, row);
    return { ...row };
  });
  let currentTenant = tenantId;
  const tenantPrisma = {
    getClient: jest.fn(() => ({ tenantWorkCalendar: { findUnique, upsert } })),
    getTenantId: jest.fn(() => currentTenant),
  } as any;
  const service = new WorkCalendarService(
    tenantPrisma,
    () => new Date('2026-12-06T18:00:00.000Z'),
  );
  return {
    service,
    findUnique,
    upsert,
    rows,
    switchTenant: (id: string) => (currentTenant = id),
  };
}

describe('WorkCalendarService', () => {
  describe('get()', () => {
    it('returns the defaults (Mon–Fri, no rest days) and the statutory holidays of the business year when no row exists', async () => {
      const { service, findUnique } = makeService();
      const res = await service.get();
      expect(findUnique).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-1' },
      });
      expect(res).toMatchObject({
        isDefault: true,
        workingDays: [1, 2, 3, 4, 5],
        companyRestDays: [],
        year: 2026,
        companyRestDaysInYear: [],
        updatedAt: null,
      });
      expect(res.statutoryHolidays).toHaveLength(7);
      expect(res.statutoryHolidays[0]).toEqual({
        date: '2026-01-01',
        name: 'Año Nuevo',
      });
    });

    it('computes the statutory holidays of the requested year (2030 has 1 Oct)', async () => {
      const { service } = makeService();
      const res = await service.get(2030);
      expect(res.year).toBe(2030);
      expect(res.statutoryHolidays.map((h) => h.date)).toContain('2030-10-01');
    });
  });

  describe('year query', () => {
    it('rejects a year outside 2000–2100 before reading or writing', async () => {
      const { service, upsert } = makeService();
      await expect(service.get(1999)).rejects.toMatchObject({
        code: 'WORK_CALENDAR_INVALID_YEAR',
      });
      await expect(
        service.put({ workingDays: [1], companyRestDays: [] }, 'u', 2101),
      ).rejects.toMatchObject({ code: 'WORK_CALENDAR_INVALID_YEAR' });
      expect(upsert).not.toHaveBeenCalled();
    });
  });

  describe('put()', () => {
    it('stores the normalized calendar for the caller tenant and returns it', async () => {
      const { service, upsert } = makeService();
      const res = await service.put(
        {
          workingDays: [6, 1, 2, 3, 4, 5],
          companyRestDays: [
            { date: '2026-12-12', name: ' Guadalupe ', recurring: true },
          ],
        },
        'user-1',
        2027,
      );
      expect(upsert).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-1' },
        create: {
          tenantId: 'tenant-1',
          workingDays: [1, 2, 3, 4, 5, 6],
          companyRestDays: [
            { date: '2026-12-12', name: 'Guadalupe', recurring: true },
          ],
          updatedById: 'user-1',
        },
        update: {
          workingDays: [1, 2, 3, 4, 5, 6],
          companyRestDays: [
            { date: '2026-12-12', name: 'Guadalupe', recurring: true },
          ],
          updatedById: 'user-1',
        },
      });
      expect(res).toMatchObject({
        isDefault: false,
        workingDays: [1, 2, 3, 4, 5, 6],
        year: 2027,
        companyRestDaysInYear: [
          { date: '2027-12-12', name: 'Guadalupe', recurring: true },
        ],
        updatedAt: '2026-12-06T18:00:00.000Z',
      });
    });

    it('rejects invalid input with a 400 domain error and writes nothing', async () => {
      const { service, upsert } = makeService();
      await expect(
        service.put({ workingDays: [], companyRestDays: [] }, 'user-1'),
      ).rejects.toBeInstanceOf(WorkCalendarInvalidError);
      await expect(
        service.put(
          {
            workingDays: [1],
            companyRestDays: [{ date: '2027-02-30', name: 'X' }],
          },
          'user-1',
        ),
      ).rejects.toMatchObject({ code: 'WORK_CALENDAR_INVALID_DATE' });
      await expect(
        service.put(
          {
            workingDays: [1],
            companyRestDays: [
              { date: '2027-01-02', name: 'A' },
              { date: '2027-01-02', name: 'B' },
            ],
          },
          'user-1',
        ),
      ).rejects.toMatchObject({ code: 'WORK_CALENDAR_DUPLICATE_REST_DAY' });
      expect(upsert).not.toHaveBeenCalled();
    });
  });

  describe('tenant isolation', () => {
    it('a calendar saved by one sucursal is not visible to another', async () => {
      const { service, switchTenant, findUnique } = makeService('tenant-a');
      await service.put(
        { workingDays: [1, 2, 3, 4, 5, 6], companyRestDays: [] },
        'user-a',
      );
      switchTenant('tenant-b');
      const other = await service.get();
      expect(findUnique).toHaveBeenLastCalledWith({
        where: { tenantId: 'tenant-b' },
      });
      expect(other.isDefault).toBe(true);
      expect(other.workingDays).toEqual([1, 2, 3, 4, 5]);

      switchTenant('tenant-a');
      expect((await service.get()).workingDays).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });

  describe('getCalendar()', () => {
    it('falls back to the default calendar when the stored JSON is malformed', async () => {
      const { service, rows } = makeService();
      rows.set('tenant-1', {
        tenantId: 'tenant-1',
        workingDays: [1, 2, 3],
        companyRestDays: 'garbage',
        updatedAt: new Date(),
      });
      expect(await service.getCalendar()).toEqual({
        workingDays: [1, 2, 3],
        companyRestDays: [],
      });
    });
  });
});
