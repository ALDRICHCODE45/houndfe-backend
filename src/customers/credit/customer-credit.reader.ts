/**
 * customer-credit / T1 (S3) — reads the `credit` block of several customers
 * in one statement: the customer override columns plus the open / overdue
 * debt of `customerSalesMetricsSql` (the same numbers as the listing metrics
 * and the KPI strip), and the branch defaults once.
 *
 * Raw SQL is not tenant-scoped by the Prisma extension: `tenantId` is passed
 * explicitly to every statement.
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { customerSalesMetricsSql } from '../listing/customer-sales-metrics.sql';
import {
  BRANCH_CREDIT_SELECT,
  effectiveCredit,
  toCreditBlock,
  type BranchCreditSettings,
  type CustomerCreditBlock,
} from './customer-credit';

/** The settings read of a (tenant, extended or transaction) Prisma client. */
export interface BranchCreditClient {
  tenantPosSettings: {
    findUnique(args: {
      where: { tenantId: string };
      select: typeof BRANCH_CREDIT_SELECT;
    }): PromiseLike<BranchCreditSettings | null>;
  };
}

/** The slice of a (tenant or transaction) Prisma client the reader needs. */
export type CreditReaderClient = BranchCreditClient &
  Pick<PrismaClient, '$queryRaw'>;

export async function readBranchCredit(
  client: BranchCreditClient,
  tenantId: string,
): Promise<BranchCreditSettings | null> {
  return client.tenantPosSettings.findUnique({
    where: { tenantId },
    select: BRANCH_CREDIT_SELECT,
  });
}

export async function readCustomerCreditBlocks(
  client: CreditReaderClient,
  input: { tenantId: string; customerIds: string[]; overdueBefore: Date },
): Promise<Map<string, CustomerCreditBlock>> {
  const ids = [...new Set(input.customerIds)];
  if (ids.length === 0) return new Map();
  const [branch, rows] = await Promise.all([
    readBranchCredit(client, input.tenantId),
    client.$queryRaw<
      Array<{
        id: string;
        creditEnabled: boolean | null;
        creditLimitCents: number | null;
        creditDays: number | null;
        creditNote: string | null;
        openDebtCents: bigint | number;
        overdueDebtCents: bigint | number;
      }>
    >(Prisma.sql`
      SELECT c."id", c."creditEnabled", c."creditLimitCents", c."creditDays",
             c."creditNote", m."openDebtCents", m."overdueDebtCents"
      FROM "customers" c
      LEFT JOIN LATERAL (${customerSalesMetricsSql({
        tenantId: input.tenantId,
        customerId: Prisma.sql`c."id"`,
        overdueBefore: input.overdueBefore,
      })}) m ON true
      WHERE c."tenantId" = ${input.tenantId}
        AND c."id" IN (${Prisma.join(ids)})`),
  ]);
  return new Map(
    rows.map((row) => [
      row.id,
      toCreditBlock(effectiveCredit(row, branch), {
        openDebtCents: Number(row.openDebtCents ?? 0),
        overdueDebtCents: Number(row.overdueDebtCents ?? 0),
      }),
    ]),
  );
}
