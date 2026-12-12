/**
 * linked-products / T6 (S12, doc 75 §5.1 `images`) — replacing the images of
 * ONE target with copies of the source's.
 *
 * Object storage cannot join a database transaction, so the work is split
 * (doc 75 §5.3):
 *
 *   1. `prepare`, BEFORE the target transaction, as the person in the target
 *      (TenantRunnerService.runAsUser): each stored source image is copied in
 *      storage as a NEW file of the target with its own File row — the
 *      phase-1 copy (FilesService.copyAndRegister); an image by external URL
 *      only keeps its URL. Nothing of the target's images is touched yet. Any
 *      failure deletes the copies already made and throws
 *      InvalidArgumentError `IMAGES_NOT_COPIED` (→ SKIPPED VALIDATION for
 *      that branch, nothing written there);
 *   2. `replaceInTx`, INSIDE the target transaction: the target's image rows
 *      are swapped for the prepared ones (source order as `sortOrder` 0..n-1,
 *      the source's main flags); a variant image goes on the target variant
 *      linked with the same variantLinkKey (resolved here, so a variant added
 *      by `addVariant` in the same apply is found); an image of a variant not
 *      linked there is a VALIDATION error. Returns the replaced images' files
 *      (deleted after commit) and the prepared files now in use;
 *   3. `deleteFiles`, AFTER the transaction (best effort, logged, never
 *      throws): prepared copies the transaction did not keep (rollback,
 *      UNCHANGED, CONFLICT…) and, after a commit, the replaced files (like
 *      DELETE /products/:id/images/:imageId does).
 *
 * The copies never reference the source's files: deleting an image in one
 * branch never affects another.
 */
import { Injectable, Logger } from '@nestjs/common';
import { FilesService } from '../../files/files.service';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import type { LinkedImageSnapshot } from '../linked-read/linked-snapshot';
import type {
  LinkedRunResult,
  PreparedImageRow,
  PreparedImages,
} from './linked-change.types';

export const IMAGES_NOT_COPIED = 'IMAGES_NOT_COPIED';

@Injectable()
export class LinkedApplyImages {
  private readonly logger = new Logger(LinkedApplyImages.name);

  constructor(
    private readonly files: FilesService,
    private readonly runner: TenantRunnerService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  async prepare(
    tenantId: string,
    actorId: string,
    productId: string,
    images: readonly LinkedImageSnapshot[],
  ): Promise<PreparedImages> {
    const fileIds: string[] = [];
    const rows: PreparedImageRow[] = [];
    try {
      await this.runner.runAsUser(tenantId, actorId, async () => {
        for (const [sortOrder, image] of images.entries()) {
          let fileId: string | null = null;
          let url = image.url;
          if (image.file) {
            // Owned by the product until the transaction knows the target
            // variant (replaceInTx moves variant images' files to it).
            const file = await this.files.copyAndRegister({
              sourceStorageKey: image.file.storageKey,
              mimeType: image.file.mimeType,
              sizeBytes: image.file.sizeBytes,
              ownerType: 'Product',
              ownerId: productId,
              uploadedBy: actorId,
            });
            fileIds.push(file.id);
            fileId = file.id;
            url = file.url;
          }
          rows.push({
            variant: image.variantId !== null,
            variantLinkKey:
              image.variantId !== null ? image.variantLinkKey : null,
            fileId,
            url,
            isMain: image.isMain,
            sortOrder,
          });
        }
      });
    } catch (error) {
      this.logger.error(
        `Images not copied to product ${productId} in ${tenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
      await this.deleteFiles(tenantId, actorId, fileIds);
      throw new InvalidArgumentError(
        'images: the image files could not be copied to that branch; nothing was changed there',
        IMAGES_NOT_COPIED,
      );
    }
    return { rows, fileIds };
  }

  async replaceInTx(
    groupId: string,
    productId: string,
    rows: readonly PreparedImageRow[],
  ): Promise<LinkedRunResult> {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('linked images must be replaced inside the transaction');
    }
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();

    const keys = [
      ...new Set(rows.filter((r) => r.variant).map((r) => r.variantLinkKey)),
    ];
    if (keys.includes(null)) {
      throw new InvalidArgumentError(
        'images: an image belongs to a variant that is not linked to the other branches; link it or remove that image first',
      );
    }
    const links = keys.length
      ? await tx.productVariantLink.findMany({
          where: {
            groupId,
            tenantId,
            variantLinkKey: { in: keys as string[] },
          },
          select: { variantLinkKey: true, variantId: true },
        })
      : [];
    const variantOf = new Map(
      links.map((l) => [l.variantLinkKey, l.variantId]),
    );
    const missing = keys.find((k) => !variantOf.has(k!));
    if (missing) {
      throw new InvalidArgumentError(
        `images: the variant ${missing} of an image is not linked in that branch`,
      );
    }

    const old = await tx.productImage.findMany({
      where: { tenantId, productId },
      select: { fileId: true },
    });
    await tx.productImage.deleteMany({ where: { tenantId, productId } });
    if (rows.length) {
      await tx.productImage.createMany({
        data: rows.map((r) => ({
          tenantId,
          productId,
          variantId: r.variant ? variantOf.get(r.variantLinkKey!)! : null,
          fileId: r.fileId,
          url: r.url,
          isMain: r.isMain,
          sortOrder: r.sortOrder,
        })),
      });
    }
    for (const r of rows) {
      if (!r.variant || !r.fileId) continue;
      await tx.fileObject.updateMany({
        where: { tenantId, id: r.fileId },
        data: {
          ownerType: 'ProductVariant',
          ownerId: variantOf.get(r.variantLinkKey!)!,
        },
      });
    }
    return {
      obsoleteFileIds: old
        .map((i) => i.fileId)
        .filter((id): id is string => id !== null),
      usedFileIds: rows
        .map((r) => r.fileId)
        .filter((id): id is string => id !== null),
    };
  }

  async deleteFiles(
    tenantId: string,
    actorId: string,
    fileIds: readonly string[],
  ): Promise<void> {
    if (!fileIds.length) return;
    await this.runner
      .runAsUser(tenantId, actorId, async () => {
        for (const id of fileIds) {
          try {
            await this.files.delete(id);
          } catch (error) {
            this.logger.error(
              `Could not delete the file ${id} in ${tenantId}`,
              error instanceof Error ? error.stack : String(error),
            );
          }
        }
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Could not delete files in ${tenantId}`,
          error instanceof Error ? error.stack : String(error),
        );
      });
  }
}
