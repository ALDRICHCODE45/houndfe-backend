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

/**
 * bot-sale-cancel / T3 (S10; bot contract §4.3, doc 74 §5.1) — the bank of a
 * CLABE from its first three digits (the Banxico / SPEI institution code),
 * for the main banks a customer gives. A code not listed reads `null` (the
 * screen then shows only the holder and the last four digits). Names as the
 * SPEI catalog spells them.
 */
const BANKS: Readonly<Record<string, string>> = {
  '002': 'BANAMEX',
  '006': 'BANCOMEXT',
  '009': 'BANOBRAS',
  '012': 'BBVA MEXICO',
  '014': 'SANTANDER',
  '019': 'BANJERCITO',
  '021': 'HSBC',
  '030': 'BAJIO',
  '036': 'INBURSA',
  '042': 'MIFEL',
  '044': 'SCOTIABANK',
  '058': 'BANREGIO',
  '059': 'INVEX',
  '060': 'BANSI',
  '062': 'AFIRME',
  '072': 'BANORTE',
  '106': 'BANK OF AMERICA',
  '127': 'AZTECA',
  '130': 'COMPARTAMOS',
  '132': 'MULTIVA BANCO',
  '133': 'ACTINVER',
  '136': 'INTERCAM BANCO',
  '137': 'BANCOPPEL',
  '138': 'ABC CAPITAL',
  '143': 'CIBANCO',
  '145': 'BBASE',
  '147': 'BANKAOOL',
  '152': 'BANCREA',
  '156': 'SABADELL',
  '166': 'BANCO DEL BIENESTAR',
  '638': 'NU MEXICO',
  '646': 'STP',
  '722': 'MERCADO PAGO W',
};

export function bankNameOfClabe(clabe: string): string | null {
  return BANKS[clabe.slice(0, 3)] ?? null;
}
