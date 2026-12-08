/**
 * multi-axis-variants / T1 — pure axis rules (S1-S4). The HTTP + PostgreSQL
 * contract lives in products-multi-axis-variants.integration.spec.ts; these
 * pin the edge cases of the fold and the merge.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  axisTextKey,
  composeVariantName,
  legacyOptionInput,
  MAX_PRODUCT_AXES,
  normalizeAxisNames,
  resolveVariantAxisValues,
  variantCombinationKey,
  VariantCombinationDuplicateError,
} from './variant-axes';

const AXES = [
  { id: 'size', name: 'Tamaño' },
  { id: 'color', name: 'Color' },
];

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as InvalidArgumentError).code;
  }
  return undefined;
}

describe('axis text fold (S1, S3)', () => {
  it('ignores case, Spanish accents and surrounding / repeated spaces', () => {
    expect(axisTextKey('  Tamaño  ')).toBe(axisTextKey('TAMANO'));
    expect(axisTextKey('Azul  marino')).toBe(axisTextKey('azul marino'));
    expect(axisTextKey('Chico')).not.toBe(axisTextKey('Grande'));
  });

  it('combination keys keep axis order and never merge values across axes', () => {
    expect(variantCombinationKey(['Chico', 'Azul'])).toBe(
      variantCombinationKey(['chico', 'AZÚL']),
    );
    expect(variantCombinationKey(['Chico', 'Azul'])).not.toBe(
      variantCombinationKey(['Azul', 'Chico']),
    );
    expect(variantCombinationKey(['a b', 'c'])).not.toBe(
      variantCombinationKey(['a', 'b c']),
    );
  });
});

describe('composeVariantName (S4)', () => {
  it('joins trimmed values with " / "', () => {
    expect(composeVariantName([' Chico ', 'Azul'])).toBe('Chico / Azul');
    expect(composeVariantName(['Rojo'])).toBe('Rojo');
  });
});

describe('normalizeAxisNames (S1)', () => {
  it('trims and keeps order', () => {
    expect(normalizeAxisNames([' Tamaño ', 'Color'])).toEqual([
      'Tamaño',
      'Color',
    ]);
  });

  it('caps the count at 20', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `E${i}`);
    expect(normalizeAxisNames(names(MAX_PRODUCT_AXES))).toHaveLength(20);
    expect(codeOf(() => normalizeAxisNames(names(21)))).toBe(
      'PRODUCT_AXES_TOO_MANY',
    );
  });

  it('rejects blank and repeated (case/accent) names', () => {
    expect(codeOf(() => normalizeAxisNames(['  ']))).toBe(
      'PRODUCT_AXIS_NAME_REQUIRED',
    );
    expect(codeOf(() => normalizeAxisNames(['Tamaño', 'tamano']))).toBe(
      'PRODUCT_AXIS_DUPLICATE',
    );
  });
});

describe('resolveVariantAxisValues (S2)', () => {
  it('returns one trimmed value per axis in axis order, matching names loosely', () => {
    expect(
      resolveVariantAxisValues(AXES, [
        { axis: 'color', value: ' Azul ' },
        { axis: 'TAMANO', value: 'Chico' },
      ]),
    ).toEqual([
      { axisId: 'size', axis: 'Tamaño', value: 'Chico' },
      { axisId: 'color', axis: 'Color', value: 'Azul' },
    ]);
  });

  it.each([
    [
      'missing axis',
      [{ axis: 'Color', value: 'Azul' }],
      'VARIANT_AXIS_VALUE_MISSING',
    ],
    [
      'blank value',
      [
        { axis: 'Tamaño', value: ' ' },
        { axis: 'Color', value: 'Azul' },
      ],
      'VARIANT_AXIS_VALUE_MISSING',
    ],
    [
      'unknown axis',
      [
        { axis: 'Tamaño', value: 'Chico' },
        { axis: 'Color', value: 'Azul' },
        { axis: 'Estilo', value: 'X' },
      ],
      'VARIANT_AXIS_UNKNOWN',
    ],
    [
      'repeated axis',
      [
        { axis: 'Color', value: 'Azul' },
        { axis: 'color', value: 'Rojo' },
      ],
      'VARIANT_AXIS_REPEATED',
    ],
  ])('rejects a %s', (_label, input, code) => {
    expect(codeOf(() => resolveVariantAxisValues(AXES, input))).toBe(code);
  });

  it('PATCH merges over the stored values', () => {
    const current = new Map([
      ['size', 'Chico'],
      ['color', 'Azul'],
    ]);
    expect(
      resolveVariantAxisValues(AXES, [{ axis: 'Color', value: 'Negro' }], {
        current,
      }).map((v) => v.value),
    ).toEqual(['Chico', 'Negro']);
  });

  it('any option on a product without axes is an unknown axis', () => {
    expect(
      codeOf(() =>
        resolveVariantAxisValues([], [{ axis: 'Color', value: 'A' }]),
      ),
    ).toBe('VARIANT_AXIS_UNKNOWN');
    expect(resolveVariantAxisValues([], [])).toEqual([]);
  });
});

describe('legacyOptionInput (S6)', () => {
  it('maps option/value to one axis, defaulting to the first', () => {
    expect(legacyOptionInput(AXES, 'Color', 'Azul')).toEqual([
      { axis: 'Color', value: 'Azul' },
    ]);
    expect(legacyOptionInput(AXES, undefined, 'Chico')).toEqual([
      { axis: 'Tamaño', value: 'Chico' },
    ]);
    expect(legacyOptionInput(AXES, 'Color', undefined)).toEqual([]);
    expect(legacyOptionInput([], 'Color', 'Azul')).toEqual([]);
  });
});

describe('VariantCombinationDuplicateError (S3)', () => {
  it('carries the 409 code', () => {
    const error = new VariantCombinationDuplicateError('Chico / Azul');
    expect(error.code).toBe('VARIANT_COMBINATION_DUPLICATE');
    expect(error.message).toContain('Chico / Azul');
  });
});
