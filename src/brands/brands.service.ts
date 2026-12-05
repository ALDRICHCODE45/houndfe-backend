import { Inject, Injectable } from '@nestjs/common';
import { Brand } from './domain/brand.entity';
import type { IBrandRepository } from './domain/brand.repository';
import { BRAND_REPOSITORY } from './domain/brand.repository';
import { findSimilarName } from './domain/catalog-name-key';
import { CreateBrandDto } from './dto/create-brand.dto';
import { UpdateBrandDto } from './dto/update-brand.dto';
import {
  EntityNotFoundError,
  EntityAlreadyExistsError,
} from '../shared/domain/domain-error';

@Injectable()
export class BrandsService {
  constructor(
    @Inject(BRAND_REPOSITORY)
    private readonly brandRepo: IBrandRepository,
  ) {}

  async create(dto: CreateBrandDto) {
    await this.assertNoSimilarName(dto.name);
    const brand = Brand.create(crypto.randomUUID(), dto.name);
    const saved = await this.brandRepo.save(brand);
    return saved.toResponse();
  }

  async findAll() {
    const brands = await this.brandRepo.findAll();
    return brands.map((b) => b.toResponse());
  }

  async findOne(id: string) {
    const brand = await this.brandRepo.findById(id);
    if (!brand) throw new EntityNotFoundError('Brand', id);
    return brand.toResponse();
  }

  async update(id: string, dto: UpdateBrandDto) {
    const brand = await this.brandRepo.findById(id);
    if (!brand) throw new EntityNotFoundError('Brand', id);

    if (dto.name !== undefined) {
      await this.assertNoSimilarName(dto.name, id);
      brand.updateName(dto.name);
    }

    const saved = await this.brandRepo.save(brand);
    return saved.toResponse();
  }

  /**
   * audit-fixes-backend / PRODUCTOS-20 — 409 ENTITY_ALREADY_EXISTS (naming
   * the existing brand) when another brand has the same name ignoring case,
   * accents and spaces. Brands are a small global table: one read.
   */
  private async assertNoSimilarName(name: string, exceptId?: string) {
    const similar = findSimilarName(
      await this.brandRepo.findAll(),
      name,
      exceptId,
    );
    if (similar) throw new EntityAlreadyExistsError('Brand', similar.name);
  }

  async remove(id: string): Promise<void> {
    const brand = await this.brandRepo.findById(id);
    if (!brand) throw new EntityNotFoundError('Brand', id);
    // Deleting sets products.brandId = null via Prisma onDelete: SetNull
    await this.brandRepo.delete(id);
  }
}
