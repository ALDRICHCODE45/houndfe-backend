/**
 * linked-customers / T1 (S1, S4, doc 76 §6) — the «¿Aplicar también en…?»
 * preference for linked customers. Stored per person in `user_preferences`
 * under key `linked-customers` (not per branch: it follows the person across
 * branches and devices), independent of the `linked-products` one. Same modes
 * as doc 75 §7. No row, or an unreadable one, means the default `ASK`.
 */
import { Injectable } from '@nestjs/common';
import {
  APPLY_MODES,
  type ApplyMode,
} from '../product-links/linked-products-preference';
import { PrismaService } from '../shared/prisma/prisma.service';

export const LINKED_CUSTOMERS_PREFERENCE_KEY = 'linked-customers';

export interface LinkedCustomersPreferenceValue {
  applyMode: ApplyMode;
}

function isApplyMode(value: unknown): value is ApplyMode {
  return (APPLY_MODES as readonly unknown[]).includes(value);
}

@Injectable()
export class LinkedCustomersPreference {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<LinkedCustomersPreferenceValue> {
    const row = await this.prisma.userPreference.findUnique({
      where: { userId_key: { userId, key: LINKED_CUSTOMERS_PREFERENCE_KEY } },
      select: { value: true },
    });
    const stored = row?.value as { applyMode?: unknown } | null | undefined;
    return {
      applyMode: isApplyMode(stored?.applyMode) ? stored.applyMode : 'ASK',
    };
  }

  async set(
    userId: string,
    applyMode: ApplyMode,
  ): Promise<LinkedCustomersPreferenceValue> {
    const value = { applyMode };
    await this.prisma.userPreference.upsert({
      where: { userId_key: { userId, key: LINKED_CUSTOMERS_PREFERENCE_KEY } },
      create: { userId, key: LINKED_CUSTOMERS_PREFERENCE_KEY, value },
      update: { value },
    });
    return value;
  }
}
