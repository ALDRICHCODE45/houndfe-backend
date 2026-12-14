/**
 * linked-products / T10 (S9, S13, doc 75 §6.4) — `DELETE /products/:id/link`:
 * take the product out of its group. update:Product only in the session
 * branch (the route's guard): the other members stay linked among
 * themselves and nothing of theirs is written.
 *
 * The product must be of the session branch (404 like `GET /products/:id`)
 * and in a real group (2+ members), else 404 PRODUCT_NOT_LINKED. In ONE
 * transaction, under the product lock and the group lock: the UNLINK audit
 * row (written before a dissolve, which then nulls its groupId like every
 * row of a dissolved group), the member row and its variant links, keys
 * left with a single row, and the group itself when one member is left.
 * No product field and no stock is touched.
 */
import { Injectable } from '@nestjs/common';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { isRealGroup, productNotLinked } from './linked-variant-pairing';
import { ProductLinkStore } from './product-link.store';

@Injectable()
export class ProductUnlinker {
  constructor(private readonly store: ProductLinkStore) {}

  async unlink(
    actorId: string,
    sessionTenantId: string,
    productId: string,
  ): Promise<void> {
    if (!(await this.store.productExists(sessionTenantId, productId))) {
      throw new EntityNotFoundError('Product', productId);
    }
    const ref = { tenantId: sessionTenantId, productId };
    await this.store.transaction(async (tx) => {
      await this.store.lockProducts(tx, [ref]);
      const membership = await this.store.lockedMembership(tx, ref);
      if (!isRealGroup(membership)) throw productNotLinked();
      await this.store.recordEvents(tx, [
        {
          groupId: membership.groupId,
          actorId,
          sourceTenantId: sessionTenantId,
          targetTenantId: sessionTenantId,
          // T12 — the product that leaves is both sides of its own unlink.
          sourceProductId: productId,
          targetProductId: productId,
          op: 'UNLINK',
          fields: [],
          excludedKeys: [],
          warnings: [],
          status: 'UNLINKED',
          reason: null,
          code: null,
        },
      ]);
      await this.store.removeMember(tx, membership.groupId, ref);
    });
  }
}
