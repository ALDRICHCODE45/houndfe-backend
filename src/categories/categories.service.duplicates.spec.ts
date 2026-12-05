/**
 * audit-fixes-backend / PRODUCTOS-20 — a new or renamed category whose name
 * equals an existing one ignoring case, accents and extra spaces is rejected
 * with 409 ENTITY_ALREADY_EXISTS naming the existing category. Near
 * duplicates with different words («Acuario» / «Acuarios») are a data
 * decision (reported, not merged here).
 */
import { CategoriesService } from './categories.service';
import { Category } from './domain/category.entity';
import type { ICategoryRepository } from './domain/category.repository';
import { EntityAlreadyExistsError } from '../shared/domain/domain-error';

function makeRepo(names: string[]) {
  const categories = names.map((name, i) =>
    Category.fromPersistence({
      id: `c${i}`,
      name,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
  );
  const save = jest.fn((entry: unknown) => Promise.resolve(entry));
  const repo = {
    findById: jest.fn((id: string) =>
      Promise.resolve(categories.find((c) => c.id === id) ?? null),
    ),
    findByName: jest.fn((name: string) =>
      Promise.resolve(categories.find((c) => c.name === name) ?? null),
    ),
    findAll: jest.fn(() => Promise.resolve(categories)),
    save,
    delete: jest.fn(),
  } as unknown as ICategoryRepository;
  return { repo, save };
}

describe('CategoriesService — similar names (PRODUCTOS-20)', () => {
  it.each([
    'ALIMENTO PARA PERRO',
    'alimento  para perro',
    'Alimento para pérro',
  ])('rejects creating %p when «Alimento para perro» exists', async (name) => {
    const { repo, save } = makeRepo(['Alimento para perro']);
    const service = new CategoriesService(repo);

    const error = await service.create({ name }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EntityAlreadyExistsError);
    expect((error as Error).message).toBe(
      'Category "Alimento para perro" already exists',
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('rejects renaming onto another category, allows re-casing itself', async () => {
    const { repo } = makeRepo(['Acuario', 'Juguetes']);
    const service = new CategoriesService(repo);

    await expect(service.update('c1', { name: 'ACUARIO' })).rejects.toThrow(
      'Category "Acuario" already exists',
    );
    await expect(
      service.update('c1', { name: 'JUGUETES' }),
    ).resolves.toMatchObject({ name: 'JUGUETES' });
  });
});
