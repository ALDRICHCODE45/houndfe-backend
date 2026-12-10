/**
 * bot-sale-cancel / T1 (bot contract §4.3, doc 74 §5.5) — a Mexican CLABE:
 * 18 digits whose last one is the check digit of the first 17 with the
 * weights 3, 7, 1 repeated: sum of `(digit × weight) mod 10`, check =
 * `(10 − (sum mod 10)) mod 10`.
 */
const WEIGHTS = [3, 7, 1] as const;

export function isValidClabe(value: string): boolean {
  if (!/^[0-9]{18}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += (Number(value[i]) * WEIGHTS[i % 3]) % 10;
  }
  return (10 - (sum % 10)) % 10 === Number(value[17]);
}
