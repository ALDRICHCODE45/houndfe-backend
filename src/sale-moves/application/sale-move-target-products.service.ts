/**
 * move-sale / L14 (doc 79 §3.1) — GET /sales/:id/move/target-products: the
 * products of the TARGET branch a not-linked line can be linked to
 * («Vincular con uno existente», LINK_EXISTING).
 *
 * Checks, in order (nothing of the target is read before the last one):
 *   1. the query (q / limit / cursor)               → 400 INVALID_ARGUMENT
 *   2. the sale is in the session (origin) branch  → 404 SALE_NOT_FOUND
 *   3. the target is another branch                → 400 SAME_BRANCH
 *   4. active membership + read:Product there      → 403 NOT_A_MEMBER /
 *                                                     TARGET_INACTIVE /
 *                                                     NO_PERMISSION
 * The route guard already asked move:Sale in the origin. Same error body as
 * the move (`moveHttpError`: statusCode, error = code, code, message).
 *
 * Rows: only what a LINK_EXISTING resolution accepts (verify M3): products
 * not archived, not lot-tracked, not sold in bulk; a product with variants
 * lists its variants (a variant line needs its variant paired), the others
 * list themselves. Every query names the target tenant (SaleMoveReader).
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from '../../product-links/branch-authority';
import { MoveRuleError } from '../domain/move-command';
import {
  pageOfTargetProducts,
  parseTargetSearch,
  type TargetProductsPage,
  type TargetSearchQuery,
} from '../domain/move-target-search';
import { SaleMoveReader } from '../infrastructure/sale-move.reader';
import { moveHttpError } from './sale-move-command.service';
import { saleNotFound } from './sale-move-eligibility.service';

export interface TargetProductsRequest {
  targetTenantId: string;
  q?: unknown;
  limit?: unknown;
  cursor?: unknown;
}

const forbidden = (code: string, message: string) =>
  moveHttpError(new MoveRuleError(403, code, message));

@Injectable()
export class SaleMoveTargetProducts {
  constructor(
    private readonly reader: SaleMoveReader,
    private readonly authority: BranchAuthority,
  ) {}

  async search(
    userId: string,
    originTenantId: string,
    saleId: string,
    request: TargetProductsRequest,
  ): Promise<TargetProductsPage> {
    let query: TargetSearchQuery;
    try {
      query = parseTargetSearch(request);
    } catch (error) {
      if (error instanceof MoveRuleError) throw moveHttpError(error);
      throw error;
    }
    const sale = await this.reader.loadSale(originTenantId, saleId);
    if (!sale) throw saleNotFound();

    const targetTenantId = request.targetTenantId;
    if (targetTenantId === originTenantId)
      throw moveHttpError(
        new MoveRuleError(
          400,
          'SAME_BRANCH',
          'the target must be another branch',
        ),
      );
    const access = await this.authority.accessIn(userId, targetTenantId);
    if (access.kind === 'NOT_A_MEMBER')
      throw forbidden('NOT_A_MEMBER', 'not a member of the target branch');
    if (access.kind !== 'OK')
      throw forbidden('TARGET_INACTIVE', 'the target branch is inactive');
    if (!access.ability.can('read', 'Product'))
      throw forbidden(
        'NO_PERMISSION',
        'read:Product is required in the target branch',
      );

    const rows = await this.reader.targetProducts(targetTenantId, query);
    return pageOfTargetProducts(rows, query.limit);
  }
}
