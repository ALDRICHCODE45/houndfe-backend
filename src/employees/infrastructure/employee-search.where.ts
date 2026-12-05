import type { Prisma } from '@prisma/client';

/**
 * AUTH-RRHH-07 — employee search by full name.
 *
 * The term is split on whitespace; EVERY word must match (case-insensitive
 * `contains`) at least one of first name, last name or employee number. So
 * «Luis Andrade», «andrade luis» and «Luis» all find Luis Andrade, while
 * «Luis Gómez» does not. Returns `undefined` for a blank term (no filter).
 */
export function buildEmployeeSearchWhere(
  search: string | undefined | null,
): Prisma.EmployeeWhereInput | undefined {
  const tokens = (search ?? '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  return {
    AND: tokens.map((token) => ({
      OR: [
        { firstName: { contains: token, mode: 'insensitive' as const } },
        { lastName: { contains: token, mode: 'insensitive' as const } },
        { employeeNumber: { contains: token, mode: 'insensitive' as const } },
      ],
    })),
  };
}
