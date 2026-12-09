/**
 * pos-manager-approval / T1 (S1) — per-sucursal POS settings.
 *
 * The controller has already admitted the path tenant (own JWT tenant, or
 * `manage:all`). The base client is used with an explicit `tenantId` on every
 * query (shipping-support-policy precedent), so the same service also serves
 * the sales approval gate and cross-tenant admin reads; `TenantPosSettings`
 * is still listed in TENANT_SCOPED_MODELS as the fail-open allowlist requires.
 */
import { Injectable } from '@nestjs/common';
import type { TenantPosSettings } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  DEFAULT_POS_SETTINGS,
  assertValidPosSettings,
  normalizeCreditReminderOffsets,
  type PosSettingsInput,
  type PosSettingsResponse,
} from '../domain/pos-settings';

const toResponse = (row: TenantPosSettings | null): PosSettingsResponse =>
  row
    ? {
        manualPriceManagerApprovalPercent:
          row.manualPriceManagerApprovalPercent,
        stockDeductionMode: row.stockDeductionMode,
        reservedStockPolicy: row.reservedStockPolicy,
        defaultCreditDays: row.defaultCreditDays,
        defaultCreditLimitCents: row.defaultCreditLimitCents,
        creditOverLimitPolicy: row.creditOverLimitPolicy,
        creditOverduePolicy: row.creditOverduePolicy,
        creditRemindersEnabled: row.creditRemindersEnabled,
        creditReminderOffsetsDays: row.creditReminderOffsetsDays,
        updatedAt: row.updatedAt.toISOString(),
      }
    : {
        ...DEFAULT_POS_SETTINGS,
        creditReminderOffsetsDays: [
          ...DEFAULT_POS_SETTINGS.creditReminderOffsetsDays,
        ],
      };

@Injectable()
export class PosSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(tenantId: string): Promise<PosSettingsResponse> {
    return toResponse(await this.find(tenantId));
  }

  async put(
    tenantId: string,
    actorUserId: string,
    input: PosSettingsInput,
  ): Promise<PosSettingsResponse> {
    assertValidPosSettings(input);
    const data = {
      manualPriceManagerApprovalPercent:
        input.manualPriceManagerApprovalPercent,
      ...(input.stockDeductionMode !== undefined
        ? { stockDeductionMode: input.stockDeductionMode }
        : {}),
      ...(input.reservedStockPolicy !== undefined
        ? { reservedStockPolicy: input.reservedStockPolicy }
        : {}),
      // customer-credit / T1 (S1) — omitted = unchanged.
      ...(input.defaultCreditDays !== undefined
        ? { defaultCreditDays: input.defaultCreditDays }
        : {}),
      ...(input.defaultCreditLimitCents !== undefined
        ? { defaultCreditLimitCents: input.defaultCreditLimitCents }
        : {}),
      ...(input.creditOverLimitPolicy !== undefined
        ? { creditOverLimitPolicy: input.creditOverLimitPolicy }
        : {}),
      ...(input.creditOverduePolicy !== undefined
        ? { creditOverduePolicy: input.creditOverduePolicy }
        : {}),
      // customer-credit / T2 (S8) — omitted = unchanged; offsets sorted.
      ...(input.creditRemindersEnabled !== undefined
        ? { creditRemindersEnabled: input.creditRemindersEnabled }
        : {}),
      ...(input.creditReminderOffsetsDays !== undefined
        ? {
            creditReminderOffsetsDays: normalizeCreditReminderOffsets(
              input.creditReminderOffsetsDays,
            ),
          }
        : {}),
      updatedById: actorUserId,
    };
    const row = await this.prisma.tenantPosSettings.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    return toResponse(row);
  }

  /** The approval threshold of the sucursal; null = never (default). */
  async thresholdPercent(tenantId: string): Promise<number | null> {
    const row = await this.find(tenantId);
    return row?.manualPriceManagerApprovalPercent ?? null;
  }

  private find(tenantId: string): Promise<TenantPosSettings | null> {
    return this.prisma.tenantPosSettings.findUnique({ where: { tenantId } });
  }
}
