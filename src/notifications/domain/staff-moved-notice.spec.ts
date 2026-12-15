/**
 * move-user-customer / T8 (doc 80 §3.3 step 6, §3.5) — the STAFF_MOVED
 * notice: written in the move's transaction for EACH branch (origin and
 * target), delivered to the holders of `move:User` there and — target only —
 * to the moved person (still an active member there). One notice per move
 * and branch (dedupKey).
 */
import { toNotificationView } from './notification-view';
import {
  STAFF_MOVED_NOTICE,
  asStaffMovedNotice,
  staffMovedDedupKey,
  staffMovedNoticeText,
  staffMovedRecipients,
  type StaffMovedNotice,
} from './staff-moved-notice';

const notice = (over: Partial<StaffMovedNotice> = {}): StaffMovedNotice => ({
  type: STAFF_MOVED_NOTICE,
  side: 'ORIGIN',
  moveId: 'move-1',
  userId: 'u-ana',
  userName: 'Ana López',
  fromTenantId: 'centro',
  toTenantId: 'norte',
  keepOrigin: false,
  movedByUserId: 'u-luis',
  movedByName: 'Luis',
  reason: 'Se dio de alta en Centro por error',
  dedupKey: staffMovedDedupKey('move-1'),
  ...over,
});

describe('STAFF_MOVED notice (doc 80 §3.5)', () => {
  it('parses only its own type; a malformed one is a poison row', () => {
    expect(asStaffMovedNotice({ type: 'SALE_MOVED' })).toBeNull();
    expect(asStaffMovedNotice(null)).toBeNull();
    expect(asStaffMovedNotice(notice())).toEqual(notice());
    expect(() =>
      asStaffMovedNotice({ ...notice(), keepOrigin: 'no' } as unknown),
    ).toThrow('malformed staff moved notice payload');
    expect(() =>
      asStaffMovedNotice({ ...notice(), side: 'BOTH' } as unknown),
    ).toThrow('malformed staff moved notice payload');
  });

  it('one notice per move and branch (the dedup key of the move)', () => {
    expect(staffMovedDedupKey('move-1')).toBe('staff-moved:move-1');
  });

  it('recipients: move:User holders; the target adds the moved person (still a member) flagged as self, once', () => {
    expect(
      staffMovedRecipients(['u-luis', 'u-gerente'], 'u-ana', 'ORIGIN', true),
    ).toEqual([
      { userId: 'u-luis', self: false },
      { userId: 'u-gerente', self: false },
    ]);
    expect(staffMovedRecipients(['u-luis'], 'u-ana', 'TARGET', true)).toEqual([
      { userId: 'u-luis', self: false },
      { userId: 'u-ana', self: true },
    ]);
    // Not a member of the target any more (moved again / removed): no row.
    expect(staffMovedRecipients(['u-luis'], 'u-ana', 'TARGET', false)).toEqual([
      { userId: 'u-luis', self: false },
    ]);
    // A holder who is the moved person: one row, flagged self.
    expect(
      staffMovedRecipients(['u-ana', 'u-luis'], 'u-ana', 'TARGET', true),
    ).toEqual([
      { userId: 'u-ana', self: true },
      { userId: 'u-luis', self: false },
    ]);
    // Phase 4 polish: `self` only on the target side — in the origin (e.g.
    // «Se queda en las dos», still holding move:User there) the moved
    // person gets the staff notice, never «Te movieron a …».
    expect(
      staffMovedRecipients(['u-ana', 'u-luis'], 'u-ana', 'ORIGIN', true),
    ).toEqual([
      { userId: 'u-ana', self: false },
      { userId: 'u-luis', self: false },
    ]);
  });

  it('text (neutral «tú»): staff line, the moved person line, «se queda en las dos»; odd payload never throws', () => {
    const base = {
      side: 'ORIGIN' as const,
      moveId: 'move-1',
      userId: 'u-ana',
      userName: 'Ana López',
      fromBranchName: 'Centro',
      toBranchName: 'Norte',
      keepOrigin: false,
      movedByName: 'Luis',
      reason: 'Se dio de alta en Centro por error',
    };
    expect(staffMovedNoticeText(base)).toEqual({
      title: 'Empleado movido a otra sucursal',
      body: 'Ana López: de Centro a Norte, por Luis · Motivo: Se dio de alta en Centro por error',
    });
    expect(staffMovedNoticeText({ ...base, side: 'TARGET' }).title).toBe(
      'Empleado movido desde otra sucursal',
    );
    expect(
      staffMovedNoticeText({ ...base, side: 'TARGET', self: true }),
    ).toEqual({
      title: 'Te movieron a Norte',
      body: 'Luis te movió de Centro a Norte · Motivo: Se dio de alta en Centro por error',
    });
    expect(
      staffMovedNoticeText({
        ...base,
        side: 'TARGET',
        keepOrigin: true,
        self: true,
      }).title,
    ).toBe('Ahora también trabajas en Norte');
    expect(staffMovedNoticeText({ ...base, keepOrigin: true }).body).toContain(
      ' · Se queda en las dos sucursales',
    );
    expect(staffMovedNoticeText({}).body).toBe('—: de — a —, por —');
  });

  it('the inbox view: type STAFF_MOVED, no request / sale / customer ids', () => {
    const view = toNotificationView({
      id: 'n-1',
      type: 'STAFF_MOVED',
      payload: {
        side: 'TARGET',
        moveId: 'move-1',
        userId: 'u-ana',
        userName: 'Ana López',
        fromBranchName: 'Centro',
        toBranchName: 'Norte',
        keepOrigin: false,
        movedByName: 'Luis',
        reason: 'x',
        self: true,
      },
      requestId: null,
      createdAt: new Date('2026-12-15T16:16:00.000Z'),
      readAt: null,
      requestStatus: null,
    });
    expect(view).toMatchObject({
      type: 'STAFF_MOVED',
      title: 'Te movieron a Norte',
      requestId: null,
      saleId: null,
      customerId: null,
      folio: null,
    });
  });
});
