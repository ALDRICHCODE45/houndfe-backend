import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CsvEnum, type MultiValue } from '../../shared/listing';
import {
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_SCOPES,
  type SearchScope,
} from '../domain/search.types';

/** `scopes` CSV values (S7). */
export const SearchScopeValue = Object.fromEntries(
  SEARCH_SCOPES.map((scope) => [scope, scope]),
) as { [K in SearchScope]: K };

/** global-search T2 (S7) — query of `GET /search`. */
export class SearchQueryDto {
  /** Free text; trimmed and cut to 100 characters by the service. */
  @IsString()
  @MaxLength(200)
  q!: string;

  /** CSV of scopes; absent = all. Unknown values → 400. */
  @IsOptional()
  @CsvEnum(SearchScopeValue, { max: SEARCH_SCOPES.length, field: 'scopes' })
  scopes?: MultiValue<SearchScope>;

  /** Items per group: default 3 («Todo»), max 10. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(SEARCH_LIMIT_MAX)
  limit: number = SEARCH_LIMIT_DEFAULT;
}
