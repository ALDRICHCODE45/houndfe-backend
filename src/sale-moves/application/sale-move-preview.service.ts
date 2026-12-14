/**
 * move-sale / T1 (doc 79 §3; S5, S6, S8) — POST /sales/:id/move/preview.
 * Read-only: no side effects, no lock, no folio allocation. Every read names
 * its tenant (SaleMoveReader).
 *
 *   1. Eligibility for that target (SaleMoveEligibility.assess). Any sale or
 *      target blocker → 422 MOVE_BLOCKED with `codes` (sale first) and the
 *      blockers in words; no target data is read.
 *   2. Lines: LINKED through the product link group + variant links
 *      (target product / variant, stock on hand and after — accumulated,
 *      `negativeWarning`, allowed by S6), else NOT_LINKED with COPY /
 *      LINK_EXISTING and SKU / barcode candidates (doc 75 §6.1 matching).
 *   3. Customer: LINKED (doc 76) / NOT_LINKED (COPY, NO_CUSTOMER and, with
 *      a linkable duplicate-check candidate of the target, LINK_EXISTING)
 *      / NONE.
 *   4. Payments: cash → the target till's cash; every other method gets all
 *      ACTIVE target catalog methods of its type, one suggested (S8).
 *   5. Origin till (the session of the sale's cash movements; OPEN/CLOSED),
 *      the person's writable target tills, the next target folio (peek).
 *   6. `token` (move-token.ts): per-section hashes (SALE, STOCK, LINKS,
 *      CUSTOMER, TILLS, METHODS) of everything shown, except the folio peek
 *      (another sale may take it meanwhile; the move allocates its own) and
 *      the candidates' match tokens (re-sealed every hour). `expiresAt`.
 *      `sectionHashes` recomputes them for the phase-2 check.
 */
import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { MoveBlocker } from '../domain/move-blockers';
import {
  customerTarget,
  lineNetCents,
  nextFolioPeek,
  paymentMethodOptions,
  projectStock,
  salePeriod,
  tillStatus,
  type CustomerTargetView,
  type TargetMethodOption,
} from '../domain/move-preview';
import {
  MOVE_TOKEN_TTL_MS,
  MoveTokenSigner,
  sectionHashes,
  type MoveSectionHashes,
  type MoveTokenState,
} from '../domain/move-token';
import { MoveCustomerCandidates } from '../infrastructure/move-customer-candidates';
import {
  SaleMoveReader,
  catalogNameOf,
  type LineCandidate,
  type MoveSale,
} from '../infrastructure/sale-move.reader';
import { SaleMoveEligibility } from './sale-move-eligibility.service';

export const MOVE_BLOCKED = 'MOVE_BLOCKED';

export type MoveLineTarget =
  | {
      status: 'LINKED';
      productId: string;
      variantId: string | null;
      stockOnHand: number | null;
      stockAfter: number | null;
      negativeWarning: boolean;
    }
  | {
      status: 'NOT_LINKED';
      options: ['COPY', 'LINK_EXISTING'];
      candidates: LineCandidate[];
    };

export interface MoveLineView {
  lineId: string;
  name: string;
  variantName: string | null;
  quantity: number;
  totalCents: number;
  target: MoveLineTarget;
}

export interface MovePaymentView {
  paymentId: string;
  method: MoveSale['payments'][number]['method'];
  amountCents: number;
  originMethodName: string | null;
  targetMethodOptions?: TargetMethodOption[];
}

export interface MovePreviewView {
  token: string;
  expiresAt: string;
  saleId: string;
  folio: string | null;
  targetTenantId: string;
  targetName: string | null;
  nextFolio: string;
  blockers: MoveBlocker[];
  warnings: 'NEGATIVE_STOCK'[];
  lines: MoveLineView[];
  customer: CustomerTargetView;
  payments: MovePaymentView[];
  originTill: {
    cashSessionId: string;
    status: 'OPEN' | 'CLOSED';
    registerName: string;
  } | null;
  targetTills: {
    cashSessionId: string;
    registerName: string;
    openedBy: string;
  }[];
  totals: {
    subtotalCents: number;
    discountCents: number;
    totalCents: number;
    paidCents: number;
    changeDueCents: number;
  };
}

type Unsigned = Omit<MovePreviewView, 'token' | 'expiresAt'>;

export function moveBlocked(
  blockers: MoveBlocker[],
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: 422,
    error: MOVE_BLOCKED,
    code: MOVE_BLOCKED,
    message: 'The sale cannot be moved to that branch',
    codes: blockers.map((b) => b.code),
    blockers,
  });
}

@Injectable()
export class SaleMovePreview {
  constructor(
    private readonly eligibility: SaleMoveEligibility,
    private readonly reader: SaleMoveReader,
    private readonly signer: MoveTokenSigner,
    private readonly customerCandidates: MoveCustomerCandidates,
  ) {}

  async preview(
    userId: string,
    originTenantId: string,
    saleId: string,
    targetTenantId: string,
    now: Date = new Date(),
  ): Promise<MovePreviewView> {
    const { view, state } = await this.build(
      userId,
      originTenantId,
      saleId,
      targetTenantId,
      now,
    );
    return {
      token: this.signer.issue(sectionHashes(state), now),
      expiresAt: new Date(now.getTime() + MOVE_TOKEN_TTL_MS).toISOString(),
      ...view,
    };
  }

  /**
   * The section hashes of what a preview would show right now (the move of
   * phase 2 verifies the token against them and reports the changed
   * sections). Throws like `preview` when blocked.
   */
  async sectionHashes(
    userId: string,
    originTenantId: string,
    saleId: string,
    targetTenantId: string,
    now: Date = new Date(),
  ): Promise<MoveSectionHashes> {
    const { state } = await this.build(
      userId,
      originTenantId,
      saleId,
      targetTenantId,
      now,
    );
    return sectionHashes(state);
  }

  private async build(
    userId: string,
    originTenantId: string,
    saleId: string,
    targetTenantId: string,
    now: Date,
  ): Promise<{ view: Unsigned; state: MoveTokenState }> {
    const {
      sale,
      view: eligibility,
      targetTills,
    } = await this.eligibility.assess(
      userId,
      originTenantId,
      saleId,
      targetTenantId,
    );
    const blockers: MoveBlocker[] = [
      ...eligibility.blockers,
      ...(eligibility.target?.blockers ?? []),
    ];
    // With a target, canMove ⇔ no sale and no target blocker.
    if (blockers.length > 0) throw moveBlocked(blockers);

    const [links, catalog, originTill, folioLast, linkedCustomer] =
      await Promise.all([
        this.reader.lineLinks(sale, targetTenantId),
        this.reader.activeCatalog(targetTenantId),
        this.reader.originTill(sale),
        this.reader.folioLastNumber(targetTenantId, salePeriod(now)),
        sale.customerId
          ? this.reader.linkedCustomer(
              originTenantId,
              sale.customerId,
              targetTenantId,
            )
          : Promise.resolve(null),
      ]);

    const stock = projectStock(
      sale.items.map((item) => {
        const link = links.get(item.id);
        return link?.status === 'LINKED'
          ? {
              key: `${link.productId}|${link.variantId ?? ''}`,
              onHand: link.stockOnHand,
              quantity: item.quantity,
            }
          : { key: null, onHand: null, quantity: item.quantity };
      }),
    );

    const lines: MoveLineView[] = [];
    for (const [index, item] of sale.items.entries()) {
      const link = links.get(item.id);
      const projection = stock[index];
      const target: MoveLineTarget =
        link?.status === 'LINKED' && projection
          ? {
              status: 'LINKED',
              productId: link.productId,
              variantId: link.variantId,
              ...projection,
            }
          : {
              status: 'NOT_LINKED',
              options: ['COPY', 'LINK_EXISTING'],
              candidates: await this.reader.lineCandidates(
                item,
                targetTenantId,
              ),
            };
      lines.push({
        lineId: item.id,
        name: item.productName,
        variantName: item.variantName,
        quantity: item.quantity,
        totalCents: lineNetCents(item),
        target,
      });
    }

    const candidates =
      sale.customer && !linkedCustomer
        ? await this.customerCandidates.find(
            userId,
            originTenantId,
            sale.customer,
            targetTenantId,
          )
        : [];
    const customer = customerTarget(
      sale.customer
        ? {
            name: [sale.customer.firstName, sale.customer.lastName]
              .filter((part) => part && part.trim())
              .join(' '),
          }
        : null,
      linkedCustomer ? { customerId: linkedCustomer.customerId } : null,
      candidates,
    );

    const payments: MovePaymentView[] = sale.payments.map((payment) => {
      const originMethodName = catalogNameOf(payment.metadataJson);
      const options = paymentMethodOptions(
        payment.method,
        originMethodName,
        catalog,
      );
      return {
        paymentId: payment.id,
        method: payment.method,
        amountCents: payment.amountCents,
        originMethodName,
        ...(options ? { targetMethodOptions: options } : {}),
      };
    });

    const view: Unsigned = {
      saleId: sale.id,
      folio: sale.folio,
      targetTenantId,
      targetName: eligibility.target?.name ?? null,
      nextFolio: nextFolioPeek(folioLast, now),
      blockers: [],
      warnings: lines.some(
        (l) => l.target.status === 'LINKED' && l.target.negativeWarning,
      )
        ? ['NEGATIVE_STOCK']
        : [],
      lines,
      customer,
      payments,
      originTill: originTill
        ? {
            cashSessionId: originTill.cashSessionId,
            status: tillStatus(originTill),
            registerName: originTill.registerName,
          }
        : null,
      targetTills: targetTills.map((till) => ({
        cashSessionId: till.cashSessionId,
        registerName: till.registerName,
        openedBy: till.openedBy,
      })),
      totals: {
        subtotalCents: sale.subtotalCents,
        discountCents: sale.discountCents,
        totalCents: sale.totalCents,
        paidCents: sale.paidCents,
        changeDueCents: sale.changeDueCents,
      },
    };

    // Everything shown, per section, except the folio peek and the match
    // tokens (see the header).
    const state: MoveTokenState = {
      SALE: {
        v: 2,
        actorId: userId,
        originTenantId,
        targetTenantId,
        saleId: sale.id,
        saleVersion: sale.updatedAt,
        saleStatus: sale.status,
        customerId: sale.customerId,
        lines: lines.map((line, index) => ({
          lineId: line.lineId,
          productId: sale.items[index].productId,
          variantId: sale.items[index].variantId,
          quantity: line.quantity,
          totalCents: line.totalCents,
        })),
        payments: payments.map((p) => ({
          paymentId: p.paymentId,
          method: p.method,
          amountCents: p.amountCents,
          originMethodName: p.originMethodName,
        })),
        totals: view.totals,
      },
      STOCK: lines.map((line) =>
        line.target.status === 'LINKED'
          ? { lineId: line.lineId, stockOnHand: line.target.stockOnHand }
          : { lineId: line.lineId, stockOnHand: null },
      ),
      LINKS: lines.map((line) =>
        line.target.status === 'LINKED'
          ? {
              lineId: line.lineId,
              status: 'LINKED',
              linkGroupId: links.get(line.lineId)?.groupId ?? null,
              productId: line.target.productId,
              variantId: line.target.variantId,
            }
          : {
              lineId: line.lineId,
              status: 'NOT_LINKED',
              linkGroupId: links.get(line.lineId)?.groupId ?? null,
              candidates: line.target.candidates,
            },
      ),
      CUSTOMER: {
        linkGroupId: linkedCustomer?.groupId ?? null,
        status: customer.status,
        targetCustomerId: customer.targetCustomerId,
        options: customer.options,
        // Without matchToken: it is re-sealed every hour (match-token.ts).
        candidates: customer.candidates.map((c) => ({
          customerId: c.customerId,
          customerName: c.customerName,
          branchName: c.branchName,
          matchedBy: c.matchedBy,
          access: c.access,
          linkable: c.linkable,
          linkReason: c.linkReason ?? null,
          decision: c.decision,
        })),
      },
      TILLS: { origin: view.originTill, targets: view.targetTills },
      METHODS: payments.map((p) => ({
        paymentId: p.paymentId,
        options: p.targetMethodOptions ?? null,
      })),
    };
    return { view, state };
  }
}
