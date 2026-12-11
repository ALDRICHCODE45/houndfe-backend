/**
 * linked-products / T1 — in-memory `tenantMembership` + `userPreference`
 * tables for the offline specs. Understands exactly the query shapes used by
 * `CaslAbilityFactory.queryUserPermissions` (where {userId, tenantId} +
 * include role.permissions.permission) and by `BranchAuthority` /
 * `LinkedProductsPreference`; an unknown `where` key throws so a new query
 * shape is noticed instead of silently matching.
 */
type Grant = [action: string, subject: string];

export interface Fixture {
  tenants: Array<{ id: string; name: string; isActive: boolean }>;
  memberships: Array<{ userId: string; tenantId: string; grants: Grant[] }>;
}

type Row = Fixture['memberships'][number];
type Tenant = Fixture['tenants'][number];

interface MembershipArgs {
  where: {
    userId?: string;
    tenantId?: string;
    tenant?: { isActive?: boolean };
  };
  distinct?: Array<keyof Row>;
  include?: { role?: unknown };
  select?: Record<string, boolean | { select: Record<string, boolean> }>;
}

interface PreferenceArgs {
  where: { userId_key: { userId: string; key: string } };
  create?: { value: unknown };
  update?: { value: unknown };
}

export function fakeMembershipDb(fixture: Fixture) {
  const tenantOf = (id: string) => fixture.tenants.find((t) => t.id === id);
  const matches = (row: Row, where: MembershipArgs['where']) => {
    for (const key of Object.keys(where)) {
      if (!['userId', 'tenantId', 'tenant'].includes(key))
        throw new Error(`fake: unsupported where.${key}`);
    }
    if (where.userId !== undefined && row.userId !== where.userId) return false;
    if (where.tenantId !== undefined && row.tenantId !== where.tenantId)
      return false;
    const tenant = tenantOf(row.tenantId);
    if (!tenant) return false;
    const isActive = where.tenant?.isActive;
    return isActive === undefined || tenant.isActive === isActive;
  };
  const project = (row: Row, args: MembershipArgs) => {
    const tenant = tenantOf(row.tenantId) as Tenant;
    if (args.include?.role) {
      return {
        userId: row.userId,
        tenantId: row.tenantId,
        role: {
          permissions: row.grants.map(([action, subject]) => ({
            permission: { action, subject },
          })),
        },
      };
    }
    const out: Record<string, unknown> = {};
    for (const [key, pick] of Object.entries(args.select ?? {})) {
      if (key === 'tenant' && typeof pick === 'object') {
        out.tenant = Object.fromEntries(
          Object.keys(pick.select).map((k) => [k, tenant[k as keyof Tenant]]),
        );
      } else {
        out[key] = row[key as keyof Row];
      }
    }
    return out;
  };

  const preferences = new Map<string, unknown>();
  const prefKey = (userId: string, key: string) => `${userId}\u0000${key}`;

  return {
    tenantMembership: {
      findMany: jest.fn((args: MembershipArgs) => {
        let rows = fixture.memberships.filter((r) => matches(r, args.where));
        if (args.distinct) {
          const fields = args.distinct;
          const seen = new Set<string>();
          rows = rows.filter((r) => {
            const k = fields.map((f) => String(r[f])).join('|');
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        }
        return Promise.resolve(rows.map((r) => project(r, args)));
      }),
      findFirst: jest.fn((args: MembershipArgs) => {
        const row = fixture.memberships.find((r) => matches(r, args.where));
        return Promise.resolve(row ? project(row, args) : null);
      }),
    },
    userPreference: {
      findUnique: jest.fn((args: PreferenceArgs) => {
        const { userId, key } = args.where.userId_key;
        const k = prefKey(userId, key);
        return Promise.resolve(
          preferences.has(k)
            ? { userId, key, value: preferences.get(k) }
            : null,
        );
      }),
      upsert: jest.fn((args: PreferenceArgs) => {
        const { userId, key } = args.where.userId_key;
        const k = prefKey(userId, key);
        const value = preferences.has(k)
          ? args.update?.value
          : args.create?.value;
        preferences.set(k, value);
        return Promise.resolve({ userId, key, value });
      }),
    },
    /** Test access to the stored preference rows. */
    preferences,
  };
}
