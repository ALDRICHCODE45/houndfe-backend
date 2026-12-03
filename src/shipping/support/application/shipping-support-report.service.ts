/**
 * shipping-support-policy / T3 (S4; contract §4.3, §11.1 Q5, §12.5) — the
 * shipping support report (`GET /shipping/support-policy/report`).
 *
 * One read-only, tenant-scoped, parameterized SQL statement returns one row
 * per CONFIRMED sale of the local range whose shipping charge is backed by a
 * quote (`sales.shippingQuoteRecordId`) with a shipping cost > 0, carrying
 * the money and support snapshot of the option that priced it:
 *
 *   bot (quote `source = BOT`) — the quote row columns (one option);
 *   POS (`source = POS`)       — the option of `options` whose `optionId` is
 *                                `sales.selectedShippingOptionId`, or the
 *                                `ownRoute` block for `own_route`. The row
 *                                columns are only the headline (recommended)
 *                                option and are NOT used for POS.
 *
 * plus the sale's shipping charge and insurance flag (the charged shipping
 * is derived from the sale, not the option: T2/T3 verify D1). Grouping
 * happens in the pure domain (`buildSupportReport`); no per-row queries. Cancelled sales
 * (status CANCELED), drafts, pickups and counter sales (no quote) and FREE
 * deliveries (cost 0, nothing to support) are not part of the report.
 *
 * A staff-approved bot quote (`supportBreakdown.override`, T5 verify) also
 * carries its computed policy support; the domain reports the difference as
 * a manual adjustment.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { shippingHttpError } from '../../shipping-http-error';
import {
  buildSupportReport,
  parseSupportReportQuery,
  SUPPORT_REPORT_TIME_ZONE,
  SupportReportInvalidError,
  type SupportReport,
  type SupportReportQuery,
  type SupportReportRow,
} from '../domain/support-report';

/** `sales.selectedShippingOptionId` of an own-route POS selection. */
const OWN_ROUTE_OPTION_ID = 'own_route';

@Injectable()
export class ShippingSupportReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(
    tenantId: string,
    raw: { from?: unknown; to?: unknown; groupBy?: unknown },
  ): Promise<SupportReport> {
    let query: SupportReportQuery;
    try {
      query = parseSupportReportQuery(raw);
    } catch (error) {
      if (error instanceof SupportReportInvalidError) {
        throw shippingHttpError(
          HttpStatus.BAD_REQUEST,
          'SUPPORT_REPORT_INVALID',
          error.message,
          { field: error.field, rule: error.rule },
        );
      }
      throw error;
    }
    const rows = await this.loadRows(tenantId, query);
    return buildSupportReport(query, rows);
  }

  private loadRows(
    tenantId: string,
    query: SupportReportQuery,
  ): Promise<SupportReportRow[]> {
    const tz = SUPPORT_REPORT_TIME_ZONE;
    // Local [from, to) → UTC instants, as the analytics sales reports do.
    return this.prisma.$queryRaw<SupportReportRow[]>(Prisma.sql`
      WITH priced AS (
        SELECT
          s.channel::text AS channel,
          to_char(
            (s."confirmedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz})::date,
            'YYYY-MM-DD'
          ) AS "localDate",
          s."shippingChargeCents" AS "saleChargeCents",
          -- Bot quotes carry no insurance: never subtract one.
          CASE WHEN q.source = 'BOT' THEN NULL
            ELSE s."shippingInsuranceChargedToCustomer"
          END AS "insuranceChargedToCustomer",
          CASE
            WHEN q.source = 'BOT' THEN jsonb_build_object(
              'costCents', q."costCents",
              'creditCents', q."creditCents",
              'customerChargeCents', q."customerChargeCents",
              'supportPolicyVersion', q."supportPolicyVersion",
              'supportBreakdown', q."supportBreakdown"
            )
            WHEN s."selectedShippingOptionId" = ${OWN_ROUTE_OPTION_ID}
              THEN q."ownRoute"
            ELSE (
              SELECT o FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(q.options) = 'array'
                  THEN q.options ELSE '[]'::jsonb END
              ) AS o
              WHERE o->>'optionId' = s."selectedShippingOptionId"
              LIMIT 1
            )
          END AS charge
        FROM sales s
        JOIN shipping_quotes q
          ON q.id = s."shippingQuoteRecordId"
         AND q."tenantId" = s."tenantId"
        WHERE s."tenantId" = ${tenantId}
          AND q."tenantId" = ${tenantId}
          AND s.status = 'CONFIRMED'
          AND s."confirmedAt" >= ((${query.from}::date::timestamp AT TIME ZONE ${tz}) AT TIME ZONE 'UTC')
          AND s."confirmedAt" < ((${query.to}::date::timestamp AT TIME ZONE ${tz}) AT TIME ZONE 'UTC')
      )
      SELECT
        channel,
        "localDate",
        "saleChargeCents",
        "insuranceChargedToCustomer",
        CASE WHEN jsonb_typeof(charge->'insuranceCostCents') = 'number'
          THEN (charge->>'insuranceCostCents')::int END AS "insuranceCostCents",
        (charge->>'costCents')::int AS "costCents",
        (charge->>'creditCents')::int AS "supportCents",
        (charge->>'customerChargeCents')::int AS "customerChargeCents",
        CASE WHEN jsonb_typeof(charge->'supportPolicyVersion') = 'number'
          THEN (charge->>'supportPolicyVersion')::int END AS "policyVersion",
        CASE WHEN jsonb_typeof(charge->'supportBreakdown'->'winningRule') = 'string'
          THEN charge->'supportBreakdown'->>'winningRule' END AS "winningRule",
        -- T5 verify: staff-approved bot quote and its computed policy support.
        CASE WHEN jsonb_typeof(charge->'supportBreakdown'->'override') = 'string'
          THEN charge->'supportBreakdown'->>'override' END AS "override",
        CASE WHEN jsonb_typeof(charge->'supportBreakdown'->'computedSupportCents') = 'number'
          THEN (charge->'supportBreakdown'->>'computedSupportCents')::int
          END AS "computedSupportCents"
      FROM priced
      WHERE jsonb_typeof(charge->'costCents') = 'number'
        AND jsonb_typeof(charge->'creditCents') = 'number'
        AND jsonb_typeof(charge->'customerChargeCents') = 'number'
        AND (charge->>'costCents')::int > 0
    `);
  }
}
