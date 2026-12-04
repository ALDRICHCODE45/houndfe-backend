import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { SearchPosCatalogDto } from './dto/search-pos-catalog.dto';

/** pos-manager-approval / T4 (S6) — `inStock` query param. */
describe('SearchPosCatalogDto — inStock (S6)', () => {
  it.each([
    ['true', true],
    ['false', false],
    [true, true],
  ])('inStock=%p → %p', async (raw, expected) => {
    const dto = plainToInstance(SearchPosCatalogDto, { inStock: raw });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.inStock).toBe(expected);
  });

  it('absent → undefined (unchanged behaviour)', async () => {
    const dto = plainToInstance(SearchPosCatalogDto, {});

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.inStock).toBeUndefined();
  });

  it.each(['yes', '1', ''])('inStock=%p is rejected', async (raw) => {
    const dto = plainToInstance(SearchPosCatalogDto, { inStock: raw });

    const errors = await validate(dto);
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('inStock');
  });
});
