/**
 * linked-customers / T12 (S6, doc 76 §9.6) — `credit.shared` of GET
 * /customers/:id (and the POST / PATCH detail responses). Only with
 * `sharedCredit` on and a real link group (else null: the key is absent).
 *
 *   - totals (open / overdue debt of every member, `availableCents` against
 *     THIS sucursal's limit) are always shown: they decide whether the POS
 *     sells;
 *   - the per-sucursal breakdown only of sucursales where the person has
 *     read:CustomerCredit or read:Sale (membership + active + CASL ability
 *     there, BranchAuthority.accessIn); the others are summed into one
 *     «Otras sucursales» row. Only the sucursal NAME and the amounts are
 *     ever shown, never the other customer's id or data.
 *
 * Reads only (root client: other tenants, explicit pairs). The person comes
 * from the request context (CLS `userId`, set from the JWT); without it every
 * other sucursal is hidden.
 */
import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import {
  sharedCreditBranches,
  toSharedCreditBlock,
  type CustomerCreditBlock,
  type SharedCreditBlock,
} from '../../customers/credit/customer-credit';
import { BranchAuthority } from '../../product-links/branch-authority';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { SharedCredit } from './shared-credit';

@Injectable()
export class SharedCreditBlockReader {
  constructor(
    private readonly sharedCredit: SharedCredit,
    private readonly prisma: PrismaService,
    private readonly authority: BranchAuthority,
    private readonly cls: ClsService<TenantClsStore>,
  ) {}

  async read(input: {
    tenantId: string;
    customerId: string;
    overdueBefore: Date;
    /** The per-branch block (its limit / enabled decide availableCents). */
    block: CustomerCreditBlock;
  }): Promise<SharedCreditBlock | null> {
    const group = await this.sharedCredit.groupFor(
      this.prisma,
      input.tenantId,
      input.customerId,
    );
    if (!group) return null;
    const debt = await this.sharedCredit.debtOf(
      this.prisma,
      group,
      input.overdueBefore,
    );
    const others = debt.members.filter(
      (m) =>
        !(m.tenantId === input.tenantId && m.customerId === input.customerId),
    );
    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: others.map((m) => m.tenantId) } },
      select: { id: true, name: true },
    });
    const names = new Map(tenants.map((t) => [t.id, t.name]));
    const userId = this.cls.isActive() ? this.cls.get('userId') : undefined;
    const rows: Parameters<typeof sharedCreditBranches>[0] = [];
    for (const m of others) {
      rows.push({
        tenantId: m.tenantId,
        name: names.get(m.tenantId) ?? '',
        openDebtCents: m.openDebtCents,
        overdueDebtCents: m.overdueDebtCents,
        readable: userId ? await this.canRead(userId, m.tenantId) : false,
      });
    }
    return toSharedCreditBlock(input.block, debt, sharedCreditBranches(rows));
  }

  private async canRead(userId: string, tenantId: string): Promise<boolean> {
    const access = await this.authority.accessIn(userId, tenantId);
    return (
      access.kind === 'OK' &&
      (access.ability.can('read', 'CustomerCredit') ||
        access.ability.can('read', 'Sale'))
    );
  }
}
