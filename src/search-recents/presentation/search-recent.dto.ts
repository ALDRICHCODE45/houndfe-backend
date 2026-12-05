import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  SEARCH_RECENT_KINDS,
  SEARCH_RECENT_PAGE_REF_MAX,
  type SearchRecentKind,
} from '../domain/search-recent';

/**
 * global-search T3 (S9) — body of `POST /me/search-recents`. The global
 * ValidationPipe rejects unknown fields. Per-kind rules (uuid refId for
 * records, no refId for `query`, label ≤ 120 after trimming) live in
 * `normalizeSearchRecent` and also answer 400.
 */
export class CreateSearchRecentDto {
  @IsIn(SEARCH_RECENT_KINDS)
  kind!: SearchRecentKind;

  @IsOptional()
  @IsString()
  @MaxLength(SEARCH_RECENT_PAGE_REF_MAX)
  refId?: string | null;

  /** Checked after trimming / collapsing spaces (≤ 120). */
  @IsString()
  @MaxLength(500)
  label!: string;
}
