/**
 * linked-products / T1 (S8, doc 75 §7) — the «¿Aplicar también en…?»
 * preference. Stored per person in `user_preferences` under key
 * `linked-products` (not per branch: it follows the person across branches
 * and devices). No row, or an unreadable one, means the default `ASK`.
 */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../shared/prisma/prisma.service';

export const LINKED_PRODUCTS_PREFERENCE_KEY = 'linked-products';
export const APPLY_MODES = ['ASK', 'ALL_EXCEPT_OWN', 'ALL', 'NEVER'] as const;
export type ApplyMode = (typeof APPLY_MODES)[number];

export interface LinkedProductsPreferenceValue {
  applyMode: ApplyMode;
}

const DEFAULT: LinkedProductsPreferenceValue = { applyMode: 'ASK' };

function isApplyMode(value: unknown): value is ApplyMode {
  return (APPLY_MODES as readonly unknown[]).includes(value);
}

@Injectable()
export class LinkedProductsPreference {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<LinkedProductsPreferenceValue> {
    const row = await this.prisma.userPreference.findUnique({
      where: { userId_key: { userId, key: LINKED_PRODUCTS_PREFERENCE_KEY } },
      select: { value: true },
    });
    const stored = row?.value as { applyMode?: unknown } | null | undefined;
    return isApplyMode(stored?.applyMode)
      ? { applyMode: stored.applyMode }
      : { ...DEFAULT };
  }

  async set(
    userId: string,
    applyMode: ApplyMode,
  ): Promise<LinkedProductsPreferenceValue> {
    const value = { applyMode };
    await this.prisma.userPreference.upsert({
      where: { userId_key: { userId, key: LINKED_PRODUCTS_PREFERENCE_KEY } },
      create: { userId, key: LINKED_PRODUCTS_PREFERENCE_KEY, value },
      update: { value },
    });
    return value;
  }
}
