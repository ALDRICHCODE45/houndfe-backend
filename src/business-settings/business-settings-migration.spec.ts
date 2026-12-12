/**
 * linked-customers / T12 (S6, doc 76 §9.4) — migration drift guard (fs only):
 * one business-wide row, both switches off by default, append-only audit.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const sql = fs
  .readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20270112000000_business_settings_linked_customers/migration.sql',
    ),
    'utf8',
  )
  .replace(/^\s*--.*$/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

describe('business settings migration (T12)', () => {
  it('bounds its locks', () => {
    expect(sql.startsWith(`SET LOCAL lock_timeout = '5s';`)).toBe(true);
  });

  it.each([
    `"id" TEXT NOT NULL DEFAULT 'default'`,
    `"sharedStoreCredit" BOOLEAN NOT NULL DEFAULT false`,
    `"sharedCredit" BOOLEAN NOT NULL DEFAULT false`,
    // one row only
    `CONSTRAINT "business_settings_single_row_check" CHECK ("id" = 'default')`,
    // attribution only
    `"business_settings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL`,
    // audit: who, when, before, after; the actor is evidence
    `"before" JSONB NOT NULL`,
    `"after" JSONB NOT NULL`,
    `"business_settings_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT`,
    `CREATE INDEX "business_settings_events_key_createdAt_idx" ON "business_settings_events"("key", "createdAt" DESC);`,
    // the row exists from the start, both off
    `INSERT INTO "business_settings" ("id", "sharedStoreCredit", "sharedCredit") VALUES ('default', false, false) ON CONFLICT ("id") DO NOTHING;`,
  ])('declares %s', (fragment) => {
    expect(sql).toContain(fragment);
  });

  it('is additive only (no ALTER / DROP / UPDATE of existing tables)', () => {
    expect(sql).not.toMatch(
      /DROP |UPDATE "|ALTER TABLE "(?!business_settings)/,
    );
  });

  it('has no tenantId (one row for the whole business)', () => {
    expect(sql).not.toContain('"tenantId"');
  });
});
