/**
 * pos-orders-shipping / T4 (S5, Log L44) — SAT c_ClaveUnidad codes offered
 * by the Carta Porte unit selector (Envíos Perros `satUnitCode`).
 *
 * Static on purpose: the SAT catalog has thousands of units and neither
 * provider exposes it; a pet store ships goods counted in pieces, boxes,
 * bags or weight. Names follow the SAT catalog naming (c_ClaveUnidad,
 * CFDI 4.0). Any other valid code can still be stored in the origin
 * defaults / purchase body (`satUnitCode`: 1–3 `A–Z0–9`). The first entry is
 * the suggested default.
 */
export interface SatUnitCode {
  code: string;
  name: string;
}

export const SAT_UNIT_CODES: ReadonlyArray<Readonly<SatUnitCode>> =
  Object.freeze(
    [
      { code: 'H87', name: 'Pieza' },
      { code: 'XBX', name: 'Caja' },
      { code: 'XPK', name: 'Paquete' },
      { code: 'XBG', name: 'Bolsa' },
      { code: 'XSA', name: 'Saco' },
      { code: 'XUN', name: 'Unidad' },
      { code: 'SET', name: 'Conjunto' },
      { code: 'KT', name: 'Kit' },
      { code: 'PR', name: 'Par' },
      { code: 'KGM', name: 'Kilogramo' },
      { code: 'GRM', name: 'Gramo' },
      { code: 'LTR', name: 'Litro' },
    ].map((unit) => Object.freeze(unit)),
  );
