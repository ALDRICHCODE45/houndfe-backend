/**
 * audit-fixes-backend / PRODUCTOS-20 — «Kong» and «KONG», «Nupec» and
 * «NUPEC» were two brands. A new or renamed brand whose name equals an
 * existing one ignoring case, accents and extra spaces is rejected with 409
 * ENTITY_ALREADY_EXISTS naming the existing brand. Existing duplicates are a
 * data cleanup (reported, not changed here).
 */
import { BrandsService } from './brands.service';
import { Brand } from './domain/brand.entity';
import type { IBrandRepository } from './domain/brand.repository';
import { EntityAlreadyExistsError } from '../shared/domain/domain-error';

function makeRepo(names: string[]) {
  const brands = names.map((name, i) =>
    Brand.fromPersistence({
      id: `b${i}`,
      name,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
  );
  const save = jest.fn((entry: unknown) => Promise.resolve(entry));
  const repo = {
    findById: jest.fn((id: string) =>
      Promise.resolve(brands.find((b) => b.id === id) ?? null),
    ),
    findByName: jest.fn((name: string) =>
      Promise.resolve(brands.find((b) => b.name === name) ?? null),
    ),
    findAll: jest.fn(() => Promise.resolve(brands)),
    save,
    delete: jest.fn(),
  } as unknown as IBrandRepository;
  return { repo, save };
}

describe('BrandsService — similar names (PRODUCTOS-20)', () => {
  it.each(['KONG', 'kong', ' Kong ', 'Kóng'])(
    'rejects creating %p when «Kong» exists, naming the existing brand',
    async (name) => {
      const { repo, save } = makeRepo(['Kong', 'Nupec']);
      const service = new BrandsService(repo);

      const error = await service.create({ name }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(EntityAlreadyExistsError);
      expect((error as Error).message).toBe('Brand "Kong" already exists');
      expect(save).not.toHaveBeenCalled();
    },
  );

  it('rejects renaming a brand to the name of another one, allows a case change of itself', async () => {
    const { repo } = makeRepo(['Kong', 'Nupec']);
    const service = new BrandsService(repo);

    await expect(service.update('b1', { name: 'KONG' })).rejects.toThrow(
      'Brand "Kong" already exists',
    );
    await expect(
      service.update('b1', { name: 'NUPEC' }),
    ).resolves.toMatchObject({ name: 'NUPEC' });
  });

  it('creates a really new brand', async () => {
    const { repo } = makeRepo(['Kong']);
    const service = new BrandsService(repo);

    await expect(
      service.create({ name: 'Royal Canin' }),
    ).resolves.toMatchObject({ name: 'Royal Canin' });
  });
});
