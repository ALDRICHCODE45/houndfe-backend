/**
 * pos-manager-approval / T1 (S1) — per-sucursal POS settings.
 *
 * The controller has already admitted the path tenant (own JWT tenant, or
 * `manage:all`). The base client is used with an explicit `tenantId` on every
 * query (shipping-support-policy precedent), so the same service also serves
 * the sales approval gate and cross-tenant admin reads; `TenantPosSettings`
 * is still listed in TENANT_SCOPED_MODELS as the fail-open allowlist requires.
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, type TenantPosSettings } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  DEFAULT_POS_SETTINGS,
  assertValidPosSettings,
  normalizeCreditReminderOffsets,
  validateBotCancelSettings,
  type BotCancelSettings,
  type PosSettingsInput,
  type PosSettingsResponse,
} from '../domain/pos-settings';

/** bot-sale-cancel / T2 — the four new keys of a stored row (or defaults). */
export function botCancelSettingsOf(
  row: TenantPosSettings | null,
): BotCancelSettings {
  if (!row) {
    return {
      botCancelMode: DEFAULT_POS_SETTINGS.botCancelMode,
      botCancelApprovalThresholdCents:
        DEFAULT_POS_SETTINGS.botCancelApprovalThresholdCents,
      botCancelApprovalReminderHours:
        DEFAULT_POS_SETTINGS.botCancelApprovalReminderHours,
      refundDeductionPolicy: { ...DEFAULT_POS_SETTINGS.refundDeductionPolicy },
    };
  }
  return {
    botCancelMode: row.botCancelMode,
    botCancelApprovalThresholdCents: row.botCancelApprovalThresholdCents,
    botCancelApprovalReminderHours: row.botCancelApprovalReminderHours,
    refundDeductionPolicy: {
      type: row.refundDeductionType,
      percent:
        row.refundDeductionType === 'PERCENT' &&
        row.refundDeductionPercent !== null
          ? Number(row.refundDeductionPercent)
          : null,
    },
  };
}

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
        ...botCancelSettingsOf(row),
        // move-sale / T4 (L23) — null = no limit.
        saleMoveClosedTillCorrectionMaxDays:
          row.saleMoveClosedTillCorrectionMaxDays,
        updatedAt: row.updatedAt.toISOString(),
      }
    : {
        ...DEFAULT_POS_SETTINGS,
        creditReminderOffsetsDays: [
          ...DEFAULT_POS_SETTINGS.creditReminderOffsetsDays,
        ],
        ...botCancelSettingsOf(null),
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
    // bot-sale-cancel / T2 — the four new keys are validated against what
    // stays stored (THRESHOLD_REQUIRED looks at the result of the PUT). T2
    // verifier follow-up: that row is read under its lock (`FOR UPDATE`,
    // created first when missing) and written in the same transaction, so
    // two concurrent PUTs (mode / threshold) cannot both pass on a stale read
    // and lose one another's change.
    const touchesBotCancel =
      input.botCancelMode !== undefined ||
      input.botCancelApprovalThresholdCents !== undefined ||
      input.botCancelApprovalReminderHours !== undefined ||
      input.refundDeductionPolicy !== undefined;
    if (!touchesBotCancel) {
      return toResponse(
        await this.write(this.prisma, tenantId, actorUserId, input, null),
      );
    }
    const row = await this.prisma.$transaction(async (tx) => {
      // INSERT … ON CONFLICT DO NOTHING: concurrent first PUTs serialize on
      // the key; a refused PUT rolls the default row back.
      await tx.tenantPosSettings.createMany({
        data: [{ tenantId, updatedById: actorUserId }],
        skipDuplicates: true,
      });
      await tx.$queryRaw(Prisma.sql`
        SELECT "tenantId" FROM "tenant_pos_settings"
        WHERE "tenantId" = ${tenantId}
        FOR UPDATE`);
      const checked = validateBotCancelSettings(
        input,
        botCancelSettingsOf(
          await tx.tenantPosSettings.findUnique({ where: { tenantId } }),
        ),
      );
      if (!checked.ok) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'VALIDATION',
          message: 'VALIDATION',
          fields: checked.fields,
        });
      }
      return this.write(tx, tenantId, actorUserId, input, checked.value);
    });
    return toResponse(row);
  }

  /** The upsert of a PUT (`botCancel`: the validated four keys, or null). */
  private write(
    db: Pick<Prisma.TransactionClient, 'tenantPosSettings'>,
    tenantId: string,
    actorUserId: string,
    input: PosSettingsInput,
    botCancel: BotCancelSettings | null,
  ): Promise<TenantPosSettings> {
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
      // move-sale / T4 (L23) — omitted = unchanged; null = no limit.
      ...(input.saleMoveClosedTillCorrectionMaxDays !== undefined
        ? {
            saleMoveClosedTillCorrectionMaxDays:
              input.saleMoveClosedTillCorrectionMaxDays,
          }
        : {}),
      ...(botCancel
        ? {
            botCancelMode: botCancel.botCancelMode,
            botCancelApprovalThresholdCents:
              botCancel.botCancelApprovalThresholdCents,
            botCancelApprovalReminderHours:
              botCancel.botCancelApprovalReminderHours,
            refundDeductionType: botCancel.refundDeductionPolicy.type,
            refundDeductionPercent:
              botCancel.refundDeductionPolicy.percent === null
                ? null
                : new Prisma.Decimal(botCancel.refundDeductionPolicy.percent),
          }
        : {}),
      updatedById: actorUserId,
    };
    return db.tenantPosSettings.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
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
