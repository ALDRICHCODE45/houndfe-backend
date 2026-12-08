import type { PublicStockStatus } from '../../domain/types';

export interface PublicVariantAvailability {
  branchId: string;
  branchName: string;
  branchSlug: string;
  availability: PublicStockStatus;
  isSelected: boolean;
}

/** multi-axis-variants T3 (S6) — one value of a variant on one product axis. */
export interface PublicVariantOptionDto {
  axis: string;
  value: string;
}

/** multi-axis-variants T3 (S6) — one axis of the product, in position order. */
export interface PublicProductAxisDto {
  name: string;
  position: number;
}

export interface PublicVariantDto {
  id: string;
  name: string;
  /** Compatibility: the first axis (null for a name-only variant). */
  option: string | null;
  value: string | null;
  /** multi-axis-variants (S6) — every axis value in axis order; `[]` without axes. */
  options: PublicVariantOptionDto[];
  image: { url: string } | null;
  price: {
    priceCents: number | null;
    hidden: boolean;
  };
  availabilityByBranch: PublicVariantAvailability[];
}

export interface PublicCatalogProductDetail {
  id: string;
  name: string;
  slug: string | null;
  description: string | null;
  category: { id: string; name: string } | null;
  brand: { name: string } | null;
  images: Array<{ id: string; url: string; isMain: boolean }>;
  price: {
    priceCents: number | null;
    hidden: boolean;
  };
  availability: PublicStockStatus;
  hasVariants: boolean;
  /** multi-axis-variants (S6) — ordered axes; `[]` for name-only variants. */
  axes: PublicProductAxisDto[];
  variants: PublicVariantDto[];
  rating: null;
  featuredLabel: null;
}
