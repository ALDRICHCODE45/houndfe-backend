import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CartaPorteDto } from './pos-shipment.dto';

/**
 * The POS sends the Carta Porte inputs as they are typed; an empty field
 * means "not given" (use the origin defaults), never a 400.
 */
describe('CartaPorteDto blank fields', () => {
  const build = (plain: Record<string, unknown>) =>
    plainToInstance(CartaPorteDto, plain);

  it('treats blank or whitespace-only codes as absent', async () => {
    const dto = build({
      satProductCode: '',
      satUnitCode: '  ',
      packageType: '',
    });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.satProductCode).toBeUndefined();
    expect(dto.satUnitCode).toBeUndefined();
    expect(dto.packageType).toBeUndefined();
  });

  it('trims and keeps valid codes', async () => {
    const dto = build({ satProductCode: ' 10121800 ', satUnitCode: 'H87' });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.satProductCode).toBe('10121800');
    expect(dto.satUnitCode).toBe('H87');
  });

  it('still rejects malformed codes and keeps explicit null', async () => {
    const bad = build({ satProductCode: '123', satUnitCode: 'h87' });
    const errors = await validate(bad);
    expect(errors.map((e) => e.property).sort()).toEqual([
      'satProductCode',
      'satUnitCode',
    ]);

    const nulls = build({ satProductCode: null });
    expect(await validate(nulls)).toHaveLength(0);
    expect(nulls.satProductCode).toBeNull();
  });
});
