import { Injectable } from '@nestjs/common';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import {
  BusinessRuleViolationError,
  EntityAlreadyExistsError,
  EntityNotFoundError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import { CreatePriceListDto } from './dto/create-price-list.dto';
import { UpdatePriceListDto } from './dto/update-price-list.dto';
import { Prisma } from '@prisma/client';
import { lockCatalogLifecycle } from '../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';

/**
 * audit-fixes D33 — trims the customer-facing name; blank or `null` clears it.
 * `undefined` (omitted) stays `undefined` so PATCH keeps the stored value.
 */
function normalizeCustomerFacingName(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

@Injectable()
export class PriceListsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  async findAll() {
    return this.prisma.globalPriceList.findMany({
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });
  }

  async create(dto: CreatePriceListDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    const name = dto.name.trim();
    if (!name) {
      throw new InvalidArgumentError('Price list name cannot be empty');
    }

    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await lockCatalogLifecycle(tx, 'exclusive');
      const existing = await tx.globalPriceList.findUnique({
        where: { name },
        select: { id: true },
      });
      if (existing) {
        throw new EntityAlreadyExistsError('GlobalPriceList', name);
      }

      const customerFacingName = normalizeCustomerFacingName(
        dto.customerFacingName,
      );
      const createdGlobalList = await tx.globalPriceList.create({
        data: {
          name,
          ...(customerFacingName !== undefined ? { customerFacingName } : {}),
        },
      });

      const products = await tx.product.findMany({
        where: { tenantId },
        select: { id: true, hasVariants: true },
      });

      if (products.length) {
        await tx.priceList.createMany({
          data: products.map((product) => ({
            productId: product.id,
            globalPriceListId: createdGlobalList.id,
            priceCents: 0,
            tenantId,
          })) as Prisma.PriceListCreateManyInput[],
        });

        const productsWithVariants = products
          .filter((product) => product.hasVariants)
          .map((product) => product.id);

        if (productsWithVariants.length) {
          const variants = await tx.variant.findMany({
            where: { productId: { in: productsWithVariants }, tenantId },
            select: { id: true, productId: true },
          });

          if (variants.length) {
            const priceLists = await tx.priceList.findMany({
              where: {
                productId: { in: productsWithVariants },
                globalPriceListId: createdGlobalList.id,
                tenantId,
              },
              select: { id: true, productId: true },
            });

            const priceListByProductId = new Map(
              priceLists.map((priceList) => [
                priceList.productId,
                priceList.id,
              ]),
            );

            const variantPricesData = variants
              .map((variant) => {
                const priceListId = priceListByProductId.get(variant.productId);
                if (!priceListId) return null;

                return {
                  variantId: variant.id,
                  priceListId,
                  priceCents: 0,
                  tenantId,
                };
              })
              .filter(
                (item): item is NonNullable<typeof item> => item !== null,
              );

            if (variantPricesData.length) {
              await tx.variantPrice.createMany({
                data: variantPricesData as Prisma.VariantPriceCreateManyInput[],
              });
            }
          }
        }
      }

      return createdGlobalList;
    });
  }

  async update(id: string, dto: UpdatePriceListDto) {
    const globalPriceList = await this.prisma.globalPriceList.findUnique({
      where: { id },
      select: { id: true, isDefault: true },
    });
    if (!globalPriceList) {
      throw new EntityNotFoundError('GlobalPriceList', id);
    }

    // D33: only a rename is protected on PUBLICO; its customer-facing name
    // (e.g. «Precio regular») is exactly what the owner needs to set.
    if (globalPriceList.isDefault && dto.name !== undefined) {
      throw new BusinessRuleViolationError(
        'Cannot rename the default PUBLICO price list',
        'DEFAULT_PRICE_LIST_PROTECTED',
      );
    }

    const name = dto.name?.trim();
    if (name !== undefined && !name) {
      throw new InvalidArgumentError('Price list name cannot be empty');
    }

    if (name) {
      const duplicate = await this.prisma.globalPriceList.findUnique({
        where: { name },
        select: { id: true },
      });

      if (duplicate && duplicate.id !== id) {
        throw new EntityAlreadyExistsError('GlobalPriceList', name);
      }
    }

    const customerFacingName = normalizeCustomerFacingName(
      dto.customerFacingName,
    );
    return this.prisma.globalPriceList.update({
      where: { id },
      data: {
        ...(name ? { name } : {}),
        ...(customerFacingName !== undefined ? { customerFacingName } : {}),
      },
    });
  }

  async remove(id: string): Promise<void> {
    await this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      await lockCatalogLifecycle(tx, 'exclusive');
      const globalPriceList = await tx.globalPriceList.findUnique({
        where: { id },
        select: { id: true, isDefault: true },
      });
      if (!globalPriceList) {
        throw new EntityNotFoundError('GlobalPriceList', id);
      }

      if (globalPriceList.isDefault) {
        throw new BusinessRuleViolationError(
          'Cannot delete the default PUBLICO price list',
          'DEFAULT_PRICE_LIST_PROTECTED',
        );
      }

      await tx.globalPriceList.delete({ where: { id } });
    });
  }
}
