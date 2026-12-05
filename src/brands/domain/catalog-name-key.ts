/**
 * audit-fixes-backend / PRODUCTOS-20 — comparison key of a brand or category
 * name: case, accents and repeated/surrounding spaces do not make a new name
 * («Kong» = «KONG» = « Kóng »).
 */
export function catalogNameKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first entry whose name has the same key, excluding `exceptId`. */
export function findSimilarName<T extends { id: string; name: string }>(
  entries: readonly T[],
  name: string,
  exceptId?: string,
): T | undefined {
  const key = catalogNameKey(name);
  return entries.find(
    (entry) => entry.id !== exceptId && catalogNameKey(entry.name) === key,
  );
}
