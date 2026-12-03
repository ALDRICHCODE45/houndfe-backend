/**
 * shipping-support-policy / T1 (S1, S2; contract §1, §2, §4.2, §8) — the
 * versioned shipping support policy of each tenant.
 *
 *   getActive  — the active version, seeding version 1 on first use.
 *   view / listVersions / publish / preview — the `/shipping/support-policy`
 *                routes.
 *
 * Seed strategy (§8.2): LAZY, on the first read of a tenant (quote or
 * settings screen), `INSERT … ON CONFLICT DO NOTHING` of version 1 built from
 * the SHIPPING_CREDIT_* env rule. Idempotent and race-free by construction:
 * concurrent first reads collide on (tenantId, version) / the one-active
 * partial unique index and all re-read the same row. It covers tenants
 * created after the deploy, reads the runtime env (a SQL migration cannot)
 * and needs no boot-time loop over every tenant.
 *
 * Publish: one transaction under a per-tenant advisory lock — ensure the
 * seed, compare `expectedVersion` with the active version (409
 * POLICY_VERSION_CONFLICT on mismatch), deactivate the active row, insert
 * version max + 1 as active. The partial unique index is the backstop.
 *
 * Every query carries `tenantId` explicitly on the base client, so the
 * service also works outside a request CLS scope.
 */
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  Prisma,
  type ShippingSupportPolicy as PolicyRow,
} from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import {
  SHIPPING_QUOTES_CONFIG,
  type ShippingQuotesConfig,
} from '../../quotes/shipping-quotes.config';
import { shippingHttpError } from '../../shipping-http-error';
import {
  computeShippingSupport,
  seedPolicyFromCreditRule,
  type ShippingSupportPolicy,
  type SupportBreakdownItem,
  type SupportCap,
  type SupportPolicyDraft,
  type SupportRule,
  type SupportRuleType,
} from '../domain/shipping-support';
import { describePolicyChanges } from '../domain/support-policy-changes';
import {
  parsePreviewInput,
  parsePublishInput,
  SupportPolicyInvalidError,
  type PublishRequest,
} from '../domain/support-policy-validation';

/** The policy as the frontend sees it (handoff 40). */
export interface SupportPolicyView {
  id: string;
  version: number;
  active: boolean;
  publishedAt: string;
  actor: { id: string; name: string } | null;
  note: string | null;
  rules: SupportRule[];
  combine: 'MAX';
  appliesTo: { carrier: boolean; ownRouteSurcharge: boolean };
  maxPerOrderCents: number | null;
  botEscalation: {
    orderTotalAboveCents: number | null;
    supportAboveCents: number | null;
  };
}

export type SupportPolicyVersionView = SupportPolicyView & {
  changes: string[];
};

export type SupportPolicyWarning = 'NO_SUPPORT_APPLIES';

export interface PublishedSupportPolicyView {
  policy: SupportPolicyView;
  warnings: SupportPolicyWarning[];
}

export type BotEscalationReason = 'ORDER_OVER_LIMIT' | 'SUPPORT_OVER_LIMIT';

export interface SupportPreviewView {
  supportCents: number;
  customerChargeCents: number;
  winningRule: SupportRuleType | null;
  breakdown: SupportBreakdownItem[];
  cappedBy: SupportCap | null;
  freeShippingRemainingCents: number | null;
  wouldEscalateBot: {
    escalate: boolean;
    reasonCode: BotEscalationReason | null;
  };
  /** Null when an unsaved draft was previewed. */
  policyVersion: number | null;
}

export const DEFAULT_VERSIONS_LIMIT = 20;
export const MAX_VERSIONS_LIMIT = 100;

function toPolicy(row: PolicyRow): ShippingSupportPolicy {
  return {
    id: row.id,
    version: row.version,
    active: row.active,
    // SAFETY: `rules` is written only by this service from a validated
    // `SupportPolicyDraft` (or the seed), the shape it is read back as.
    rules: row.rules as unknown as SupportRule[],
    combine: 'MAX',
    appliesTo: {
      carrier: row.appliesToCarrier,
      ownRouteSurcharge: row.appliesToOwnRouteSurcharge,
    },
    maxPerOrderCents: row.maxPerOrderCents,
    botEscalation: {
      orderTotalAboveCents: row.botEscalationOrderTotalAboveCents,
      supportAboveCents: row.botEscalationSupportAboveCents,
    },
    note: row.note,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
  };
}

function toColumns(draft: SupportPolicyDraft) {
  return {
    rules: draft.rules as unknown as Prisma.InputJsonValue,
    combine: draft.combine,
    appliesToCarrier: draft.appliesTo.carrier,
    appliesToOwnRouteSurcharge: draft.appliesTo.ownRouteSurcharge,
    maxPerOrderCents: draft.maxPerOrderCents,
    botEscalationOrderTotalAboveCents: draft.botEscalation.orderTotalAboveCents,
    botEscalationSupportAboveCents: draft.botEscalation.supportAboveCents,
    note: draft.note,
  };
}

function invalid(error: unknown): never {
  if (error instanceof SupportPolicyInvalidError) {
    throw shippingHttpError(
      HttpStatus.BAD_REQUEST,
      'SUPPORT_POLICY_INVALID',
      error.message,
      { field: error.field, rule: error.rule },
    );
  }
  throw error;
}

type Db = Pick<PrismaService, 'shippingSupportPolicy'>;

@Injectable()
export class ShippingSupportPolicyService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SHIPPING_QUOTES_CONFIG)
    private readonly config: ShippingQuotesConfig,
  ) {}

  /** The active version of the tenant, seeding version 1 when none exists. */
  async getActive(tenantId: string): Promise<ShippingSupportPolicy> {
    const found = await this.findActive(this.prisma, tenantId);
    if (found) return toPolicy(found);
    await this.seed(this.prisma, tenantId);
    const seeded = await this.findActive(this.prisma, tenantId);
    if (!seeded) {
      // Unreachable while the publish transaction holds the invariant.
      throw new Error(`No active shipping support policy for ${tenantId}`);
    }
    return toPolicy(seeded);
  }

  async view(tenantId: string): Promise<SupportPolicyView> {
    const views = await this.withActors([await this.getActive(tenantId)]);
    return views[0];
  }

  /**
   * Newest first. Each item's `changes` compares it with the version right
   * before it (one extra row is read past the limit for the last item).
   */
  async listVersions(
    tenantId: string,
    rawLimit: unknown,
  ): Promise<{ items: SupportPolicyVersionView[] }> {
    const limit = parseLimit(rawLimit);
    await this.getActive(tenantId);
    const rows = await this.prisma.shippingSupportPolicy.findMany({
      where: { tenantId },
      orderBy: { version: 'desc' },
      take: limit + 1,
    });
    const policies = rows.map(toPolicy);
    const shown = policies.slice(0, limit);
    const views = await this.withActors(shown);
    return {
      items: views.map((view, index) => ({
        ...view,
        changes: describePolicyChanges(
          // Versions are contiguous; the row after is the previous version
          // only when it is exactly version − 1.
          policies[index + 1]?.version === shown[index].version - 1
            ? policies[index + 1]
            : null,
          shown[index],
        ),
      })),
    };
  }

  async publish(
    tenantId: string,
    userId: string,
    body: unknown,
  ): Promise<PublishedSupportPolicyView> {
    let request: PublishRequest;
    try {
      request = parsePublishInput(body);
    } catch (error) {
      invalid(error);
    }
    const { draft, expectedVersion } = request;
    const outcome = await this.prisma.$transaction(async (tx) => {
      const key = JSON.stringify(['shipping_support_policy', tenantId]);
      await tx.$queryRaw(
        // pg_advisory_xact_lock returns void; cast only its result to a scalar.
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
      );
      await this.seed(tx, tenantId);
      const active = await this.findActive(tx, tenantId);
      if (active && active.version !== expectedVersion) {
        return { kind: 'CONFLICT', row: active } as const;
      }
      const last = await tx.shippingSupportPolicy.findFirst({
        where: { tenantId },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      await tx.shippingSupportPolicy.updateMany({
        where: { tenantId, active: true },
        data: { active: false },
      });
      const created = await tx.shippingSupportPolicy.create({
        data: {
          tenantId,
          version: (last?.version ?? 0) + 1,
          active: true,
          ...toColumns(draft),
          createdByUserId: userId,
        },
      });
      return { kind: 'CREATED', row: created } as const;
    });
    if (outcome.kind === 'CONFLICT') {
      const current = (await this.withActors([toPolicy(outcome.row)]))[0];
      throw shippingHttpError(
        HttpStatus.CONFLICT,
        'POLICY_VERSION_CONFLICT',
        `The active support policy is version ${current.version}, not ${expectedVersion}; reload it`,
        { currentVersion: current.version, current },
      );
    }
    const policy = (await this.withActors([toPolicy(outcome.row)]))[0];
    return {
      policy,
      warnings:
        !draft.appliesTo.carrier && !draft.appliesTo.ownRouteSurcharge
          ? ['NO_SUPPORT_APPLIES']
          : [],
    };
  }

  async preview(tenantId: string, body: unknown): Promise<SupportPreviewView> {
    let parsed: ReturnType<typeof parsePreviewInput>;
    try {
      parsed = parsePreviewInput(body);
    } catch (error) {
      invalid(error);
    }
    const policy = parsed.policy ?? (await this.getActive(tenantId));
    const result = computeShippingSupport(policy, parsed.input);
    const cost = parsed.input.zoneType === 'FREE' ? 0 : parsed.input.costCents;
    const { orderTotalAboveCents, supportAboveCents } = policy.botEscalation;
    // §6.2 / §10: the order limit is checked first.
    const reasonCode: BotEscalationReason | null =
      orderTotalAboveCents !== null &&
      parsed.input.merchandiseTotalCents > orderTotalAboveCents
        ? 'ORDER_OVER_LIMIT'
        : supportAboveCents !== null && result.supportCents > supportAboveCents
          ? 'SUPPORT_OVER_LIMIT'
          : null;
    return {
      supportCents: result.supportCents,
      customerChargeCents: cost - result.supportCents,
      winningRule: result.winningRule,
      breakdown: result.breakdown,
      cappedBy: result.cappedBy,
      freeShippingRemainingCents: result.freeShippingRemainingCents,
      wouldEscalateBot: { escalate: reasonCode !== null, reasonCode },
      policyVersion: parsed.policy
        ? null
        : (policy as ShippingSupportPolicy).version,
    };
  }

  private findActive(db: Db, tenantId: string) {
    return db.shippingSupportPolicy.findFirst({
      where: { tenantId, active: true },
    });
  }

  /** Version 1 from the env rule; a no-op when any version 1 exists. */
  private async seed(db: Db, tenantId: string): Promise<void> {
    await db.shippingSupportPolicy.createMany({
      data: [
        {
          tenantId,
          version: 1,
          active: true,
          ...toColumns(seedPolicyFromCreditRule(this.config.credit)),
          createdByUserId: null,
        },
      ],
      skipDuplicates: true,
    });
  }

  private async withActors(
    policies: ShippingSupportPolicy[],
  ): Promise<SupportPolicyView[]> {
    const ids = [
      ...new Set(
        policies.flatMap((p) => (p.createdByUserId ? [p.createdByUserId] : [])),
      ),
    ];
    const users =
      ids.length === 0
        ? []
        : await this.prisma.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true },
          });
    const names = new Map(users.map((user) => [user.id, user.name]));
    return policies.map((policy) => ({
      id: policy.id,
      version: policy.version,
      active: policy.active,
      publishedAt: policy.createdAt.toISOString(),
      actor:
        policy.createdByUserId && names.has(policy.createdByUserId)
          ? {
              id: policy.createdByUserId,
              name: names.get(policy.createdByUserId)!,
            }
          : null,
      note: policy.note,
      rules: policy.rules,
      combine: policy.combine,
      appliesTo: { ...policy.appliesTo },
      maxPerOrderCents: policy.maxPerOrderCents,
      botEscalation: { ...policy.botEscalation },
    }));
  }
}

function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_VERSIONS_LIMIT;
  }
  const value =
    typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_VERSIONS_LIMIT) {
    invalid(new SupportPolicyInvalidError('limit', 'OUT_OF_RANGE'));
  }
  return value;
}
