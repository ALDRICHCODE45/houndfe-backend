/**
 * move-user-customer / T8 (doc 80 §3.3 step 6, §3.5) — the `STAFF_MOVED`
 * staff notice. Mirrors `SALE_MOVED` (doc 79 §7).
 *
 * The move writes, in ITS transaction (so a rollback or an idempotent replay
 * leaves none), one `chatbot_request.notify` outbox row per branch: the
 * origin (`side: ORIGIN`) and the target (`side: TARGET`), with the same
 * facts. Recipients are resolved at delivery from the permissions held
 * then:
 *
 *   - every active member holding `move:User` in that branch (by default the
 *     managers);
 *   - target only: the moved person, while still an active member there
 *     («Te movieron a Norte»; flagged `self`). A holder who is the moved
 *     person gets one row, flagged `self` in the target only (in the origin
 *     it is the staff notice).
 *
 * In-app only (no email); `requestId` null; one notice per move and branch
 * (`dedupKey` = the move id), so a replayed row never notifies twice. Branch
 * names are resolved at delivery.
 */
export const STAFF_MOVED_NOTICE = 'STAFF_MOVED';

/** The grant of the base audience, in the row's branch. */
export const STAFF_MOVED_GRANTS: ReadonlyArray<readonly [string, string]> = [
  ['move', 'User'],
];

export type StaffMovedSide = 'ORIGIN' | 'TARGET';

/** What the producer writes (outbox payload). */
export interface StaffMovedNotice {
  type: typeof STAFF_MOVED_NOTICE;
  side: StaffMovedSide;
  moveId: string;
  /** The moved person. */
  userId: string;
  userName: string | null;
  fromTenantId: string;
  toTenantId: string;
  keepOrigin: boolean;
  movedByUserId: string;
  movedByName: string | null;
  reason: string;
  dedupKey: string;
}

/** `payload` of the in-app notification (per person). */
export interface StaffMovedPayload {
  side: StaffMovedSide;
  moveId: string;
  userId: string;
  userName: string | null;
  fromBranchName: string | null;
  toBranchName: string | null;
  keepOrigin: boolean;
  movedByName: string | null;
  reason: string;
  /** This row is the moved person's own notice. */
  self?: true;
}

export const staffMovedDedupKey = (moveId: string) => `staff-moved:${moveId}`;

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** The outbox payload when it is a STAFF_MOVED notice, else `null`. */
export function asStaffMovedNotice(payload: unknown): StaffMovedNotice | null {
  const notice = payload as Partial<StaffMovedNotice> | null;
  if (!notice || notice.type !== STAFF_MOVED_NOTICE) return null;
  if (
    (notice.side !== 'ORIGIN' && notice.side !== 'TARGET') ||
    !isText(notice.moveId) ||
    !isText(notice.userId) ||
    !isTextOrNull(notice.userName) ||
    !isText(notice.fromTenantId) ||
    !isText(notice.toTenantId) ||
    typeof notice.keepOrigin !== 'boolean' ||
    !isText(notice.movedByUserId) ||
    !isTextOrNull(notice.movedByName) ||
    !isText(notice.reason) ||
    !isText(notice.dedupKey)
  ) {
    throw new Error('malformed staff moved notice payload');
  }
  return notice as StaffMovedNotice;
}

export interface StaffMovedRecipient {
  userId: string;
  self: boolean;
}

/**
 * The people to notify: the grant holders, plus (target only) the moved
 * person when still an active member there; one entry per person.
 */
export function staffMovedRecipients(
  grantHolders: readonly string[],
  movedUserId: string,
  side: StaffMovedSide,
  movedIsMember: boolean,
): StaffMovedRecipient[] {
  const byUser = new Map<string, StaffMovedRecipient>();
  // `self` («Te movieron a …») only in the target: in the origin the moved
  // person, if still a holder there, gets the staff notice (phase 4 polish).
  for (const userId of grantHolders)
    byUser.set(userId, {
      userId,
      self: side === 'TARGET' && userId === movedUserId,
    });
  if (side === 'TARGET' && movedIsMember)
    byUser.set(movedUserId, { userId: movedUserId, self: true });
  return [...byUser.values()];
}

const part = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : '—';

/** `title` / `body` of the in-app notice (neutral «tú»); never throws. */
export function staffMovedNoticeText(payload: Partial<StaffMovedPayload>): {
  title: string;
  body: string;
} {
  const from = part(payload.fromBranchName);
  const to = part(payload.toBranchName);
  const reason =
    typeof payload.reason === 'string' && payload.reason
      ? [`Motivo: ${payload.reason}`]
      : [];
  if (payload.self === true)
    return {
      title:
        payload.keepOrigin === true
          ? `Ahora también trabajas en ${to}`
          : `Te movieron a ${to}`,
      body: [
        `${part(payload.movedByName)} te movió de ${from} a ${to}`,
        ...reason,
      ].join(' · '),
    };
  return {
    title:
      payload.side === 'TARGET'
        ? 'Empleado movido desde otra sucursal'
        : 'Empleado movido a otra sucursal',
    body: [
      `${part(payload.userName)}: de ${from} a ${to}, por ${part(payload.movedByName)}`,
      ...(payload.keepOrigin === true
        ? ['Se queda en las dos sucursales']
        : []),
      ...reason,
    ].join(' · '),
  };
}
