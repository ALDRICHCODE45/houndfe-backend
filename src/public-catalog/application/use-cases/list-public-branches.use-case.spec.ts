import { ListPublicBranchesUseCase } from './list-public-branches.use-case';
import type { IPublicCatalogRepository } from '../ports/public-catalog.repository';
import type { PublicCatalogConfig } from '../services/public-catalog-config';
import type { PublicBranchDto } from '../dto/public-branch.dto';

const branch = (o: Partial<PublicBranchDto> = {}): PublicBranchDto => ({
  id: 't1',
  name: 'Centro',
  slug: 'centro',
  address: null,
  phone: null,
  ...o,
});

function build(branches: PublicBranchDto[], bot: string | null) {
  const repo = {
    findActiveBranches: jest.fn().mockResolvedValue(branches),
  } as unknown as IPublicCatalogRepository;
  const config = {
    botWhatsappNumber: () => bot,
  } as unknown as PublicCatalogConfig;
  return new ListPublicBranchesUseCase(repo, config);
}

describe('ListPublicBranchesUseCase', () => {
  it('D32: each branch keeps its own catalog WhatsApp number; others fall back to the bot number', async () => {
    const useCase = build(
      [
        branch({ id: 't1', whatsappNumber: '+5215512345678' }),
        branch({ id: 't2', slug: 'norte', whatsappNumber: null }),
      ],
      '+5215500000000',
    );
    const result = await useCase.execute();
    expect(result.map((b) => b.whatsappNumber)).toEqual([
      '+5215512345678',
      '+5215500000000',
    ]);
  });

  it('answers null when neither the branch nor the bot has a number', async () => {
    const useCase = build([branch({ whatsappNumber: null })], null);
    const [only] = await useCase.execute();
    expect(only.whatsappNumber).toBeNull();
  });
});
