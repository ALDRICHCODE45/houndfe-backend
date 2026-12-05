import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePriceListDto } from './create-price-list.dto';
import { UpdatePriceListDto } from './update-price-list.dto';

const opts = { whitelist: true, forbidNonWhitelisted: true };

describe('price-list DTOs — customerFacingName (D33)', () => {
  it.each([
    ['create', CreatePriceListDto, { name: 'VIP' }],
    ['update', UpdatePriceListDto, {}],
  ] as const)(
    '%s accepts a ≤ 60 char name, null, or omission',
    async (_l, Dto, base) => {
      for (const customerFacingName of [
        'Precio regular',
        'x'.repeat(60),
        null,
      ]) {
        const errors = await validate(
          plainToInstance(Dto, { ...base, customerFacingName }),
          opts,
        );
        expect(errors).toHaveLength(0);
      }
      expect(
        await validate(plainToInstance(Dto, { ...base }), opts),
      ).toHaveLength(0);
    },
  );

  it.each([
    ['create', CreatePriceListDto, { name: 'VIP' }],
    ['update', UpdatePriceListDto, {}],
  ] as const)(
    '%s rejects > 60 chars and non-strings',
    async (_l, Dto, base) => {
      for (const customerFacingName of ['x'.repeat(61), 42, true]) {
        const errors = await validate(
          plainToInstance(Dto, { ...base, customerFacingName }),
          opts,
        );
        expect(errors[0]?.property).toBe('customerFacingName');
      }
    },
  );
});
