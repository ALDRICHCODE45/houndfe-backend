/**
 * multi-axis-variants / T1 (S1-S4) — pure rules of product axes and the
 * values a variant carries on them.
 *
 *  - S1 axis names are free (max 50, enforced by the DTO), at most
 *    `MAX_PRODUCT_AXES`, unique per product case- and accent-insensitively;
 *  - S2 a variant has exactly one non-blank value per axis;
 *  - S3 the combination of values is unique per product, compared with the
 *    same fold (`variantCombinationKey`);
 *  - S4 the variant name is the values in axis order joined by " / ".
 *
 * The fold is `foldSearchText` (Spanish accent table + lower) over the
 * trimmed, whitespace-collapsed text. The backfill of migration
 * `20261222000000_multi_axis_variants` computes one-axis keys with the SAME
 * table in SQL, so stored keys and app keys agree by construction.
 */
import { foldSearchText } from '../../public-catalog/infrastructure/chatbot-token-search';
import {
  EntityAlreadyExistsError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';

export const MAX_PRODUCT_AXES = 20;
export const VARIANT_NAME_SEPARATOR = ' / ';
const COMBINATION_KEY_SEPARATOR = '\u001f';

export const PRODUCT_AXES_TOO_MANY = 'PRODUCT_AXES_TOO_MANY';
export const PRODUCT_AXIS_DUPLICATE = 'PRODUCT_AXIS_DUPLICATE';
export const PRODUCT_AXIS_NAME_REQUIRED = 'PRODUCT_AXIS_NAME_REQUIRED';
export const VARIANT_AXIS_VALUE_MISSING = 'VARIANT_AXIS_VALUE_MISSING';
export const VARIANT_AXIS_UNKNOWN = 'VARIANT_AXIS_UNKNOWN';
export const VARIANT_AXIS_REPEATED = 'VARIANT_AXIS_REPEATED';
export const VARIANT_COMBINATION_DUPLICATE = 'VARIANT_COMBINATION_DUPLICATE';

/**
 * S3 — 409. Extends `EntityAlreadyExistsError` so the shared
 * `DomainExceptionFilter` answers 409 with its standard body without a
 * filter change (same technique as `ProductHasActiveBackordersError`).
 */
export class VariantCombinationDuplicateError extends EntityAlreadyExistsError {
  constructor(combination?: string) {
    super('Variant', combination ?? VARIANT_COMBINATION_DUPLICATE);
    Object.assign(this, {
      code: VARIANT_COMBINATION_DUPLICATE,
      message: combination
        ? `Ya existe una variante con la combinación "${combination}"`
        : 'Ya existe una variante con esa combinación',
    });
  }
}

/** Case/accent/space-insensitive comparison key of an axis name or value. */
export function axisTextKey(text: string): string {
  return foldSearchText(text.trim().replace(/\s+/g, ' '));
}

/** S3 — the folded values in axis order (stored in `variants.combinationKey`). */
export function variantCombinationKey(values: readonly string[]): string {
  return values.map(axisTextKey).join(COMBINATION_KEY_SEPARATOR);
}

/** S4 — "Chico / Azul". */
export function composeVariantName(values: readonly string[]): string {
  return values.map((value) => value.trim()).join(VARIANT_NAME_SEPARATOR);
}

/**
 * S1 — validates and normalizes the requested axis names (trimmed, in
 * order). `label` prefixes error messages (e.g. `axes`).
 */
export function normalizeAxisNames(
  names: readonly string[],
  label = 'axes',
): string[] {
  if (names.length > MAX_PRODUCT_AXES) {
    throw new InvalidArgumentError(
      `${label}: a product can have at most ${MAX_PRODUCT_AXES} axes`,
      PRODUCT_AXES_TOO_MANY,
    );
  }
  const seen = new Set<string>();
  return names.map((raw, index) => {
    const name = (raw ?? '').trim();
    if (!name) {
      throw new InvalidArgumentError(
        `${label}[${index}].name: the axis name is required`,
        PRODUCT_AXIS_NAME_REQUIRED,
      );
    }
    const key = axisTextKey(name);
    if (seen.has(key)) {
      throw new InvalidArgumentError(
        `${label}[${index}].name: the axis "${name}" is repeated`,
        PRODUCT_AXIS_DUPLICATE,
      );
    }
    seen.add(key);
    return name;
  });
}

export interface VariantAxis {
  id: string;
  name: string;
}

export interface VariantOptionInput {
  axis: string;
  value: string;
}

export interface ResolvedAxisValue {
  axisId: string;
  axis: string;
  value: string;
}

/**
 * S2 — the variant's value on every axis, in axis order.
 *
 * `axes` must already be in position order. `current` (PATCH) holds the
 * stored value per axis id; `input` entries replace those axes. Without
 * `current` (create) the input must name every axis. Throws 400 with
 * VARIANT_AXIS_UNKNOWN / VARIANT_AXIS_REPEATED / VARIANT_AXIS_VALUE_MISSING.
 */
export function resolveVariantAxisValues(
  axes: readonly VariantAxis[],
  input: readonly VariantOptionInput[],
  options: { current?: ReadonlyMap<string, string>; label?: string } = {},
): ResolvedAxisValue[] {
  const prefix = options.label ? `${options.label}: ` : '';
  const byKey = new Map(axes.map((axis) => [axisTextKey(axis.name), axis]));
  const given = new Map<string, string>();
  for (const entry of input) {
    const axisName = (entry.axis ?? '').trim();
    const axis = byKey.get(axisTextKey(axisName));
    if (!axis) {
      throw new InvalidArgumentError(
        `${prefix}the product has no axis "${axisName}"`,
        VARIANT_AXIS_UNKNOWN,
      );
    }
    if (given.has(axis.id)) {
      throw new InvalidArgumentError(
        `${prefix}the axis "${axis.name}" is given more than once`,
        VARIANT_AXIS_REPEATED,
      );
    }
    const value = (entry.value ?? '').trim();
    if (!value) {
      throw new InvalidArgumentError(
        `${prefix}a value is required for the axis "${axis.name}"`,
        VARIANT_AXIS_VALUE_MISSING,
      );
    }
    given.set(axis.id, value);
  }
  return axes.map((axis) => {
    const value = given.get(axis.id) ?? options.current?.get(axis.id)?.trim();
    if (!value) {
      throw new InvalidArgumentError(
        `${prefix}a value is required for the axis "${axis.name}"`,
        VARIANT_AXIS_VALUE_MISSING,
      );
    }
    return { axisId: axis.id, axis: axis.name, value };
  });
}

/**
 * S6 — the legacy `option`/`value` pair maps to one axis entry when the
 * request sends no `options`: `option` names the axis (default: the first
 * axis). Returns `[]` when no value was sent.
 */
export function legacyOptionInput(
  axes: readonly VariantAxis[],
  option: string | null | undefined,
  value: string | null | undefined,
): VariantOptionInput[] {
  if (value === undefined || axes.length === 0) return [];
  return [{ axis: option?.trim() || axes[0].name, value: value ?? '' }];
}
