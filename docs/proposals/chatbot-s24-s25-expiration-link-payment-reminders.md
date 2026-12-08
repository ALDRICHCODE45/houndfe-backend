# Proposal: chatbot S24 (link EXPIRATION requests) and S25 (payment reminders)

Status: v0.3, backend evaluation of the chatbot proposals (msg 93ad0b6b, 2026-12-08). The owner decided D1-D3 on 2026-12-08 (see «Owner decisions»). S24 needs no backend change. S25: implemented on feat/payment-reminders (T1 of `odd/tasks/payment-reminders.md`; handoff `docs/frontend-handoff/66-recordatorios-de-pago.md`).

## S24 — EXPIRATION linked to the customer and the conversation

### Finding
No backend change is needed. The envelope route already does it:

- `POST /chatbot-api/requests`, scope `requests:create`, with `subtype: 'EXPIRATION'`.
  - Code: `src/chatbot-requests/presentation/bot-requests.controller.ts:41-58` and `src/chatbot-requests/domain/bot-request-envelope.ts:13-20, 62-75, 238-246`.
- Optional envelope keys: `customer {phoneCountryCode, phone}`, `conversationRef`, `lastCustomerMessageAt` and `triggerWaMessageId`.
- `detail` is today's four-key body `{sourceRequestId, type:'EXPIRATION', productId, variantId}`. Its `sourceRequestId` and `type` must match the envelope (`bot-request-intake.service.ts:597-605`).
- The backend runs the same expiration intake inside the envelope (`createWrapped`, `bot-request-intake.service.ts:381-418`), then:
  - links the Customer by canonical phone, tenant-scoped, only when exactly one customer matches; otherwise it sets `ambiguousCustomer` (`chatbot-request-wrapper.ts:328-358`);
  - stores `conversationRef` on the request, so the POS shows the conversation;
  - sets the 24 h window from `lastCustomerMessageAt`.

### Recommendation: the bot switches routes; the legacy route stays as is
We do **not** widen `POST /chatbot-api/human-decisions`. It keeps its strict four-key parser, because it has no customer columns and its idempotency hash covers only four keys.

The bot sends EXPIRATION through `POST /chatbot-api/requests`. Differences the bot must handle:

- **Idempotency:** the envelope hash covers every field. A replay with the same key but different optional keys returns 409. Use a new idempotency key per request; don't reuse keys already sent to the legacy route.
- **Envelope rules apply:** per-customer lock and dedup/merge, limits of 20 open and 10 per hour (`chatbot-request-wrapper.ts:569-578`), and a bot receipt.
- **Scopes:** `requests:create` (which the bot already uses). Polling the decision keeps `human-decisions:read`.

Deploy order: no backend deploy needed. The bot can switch whenever it wants. A smoke test in dev against `POST /chatbot-api/requests` with `subtype EXPIRATION` is recommended.

## S25 — Payment reminders for transfer orders

### Findings that change the proposal
1. **Bot sales record no payment method.** `confirmBotSale` always creates `paymentStatus CREDIT`, `paidCents 0` (`sales.service.ts:6175, 6189`). The filter «TRANSFER/CREDIT» therefore matches every unpaid bot order.
2. **`Sale.dueDate` is a generic credit term:** `confirmedAt + 15 days` (`sales.service.ts:620-636, 6163, 6203`). It is not a business deadline, so BEFORE_DUE would always fire on day 14.
3. **Pay-in-store orders** already have their own deadline (`holdExpiresAt`) and reminder (`sale.pickup_reminder`). They must be excluded, so a customer never receives two reminders.
4. **Dedup index:** the current unique index for sale feed items keys on `payload->>'holdVersion'` (`20261118020000_sale_feed_items/migration.sql:60-62`). Without it, the value is NULL and nothing dedupes, so a new partial unique index is needed.
5. **Bot reads:** the bot doesn't see `dueDate` today, in either checkout status or order history.

### Proposed contract (backend)
- **Candidates:** Sale with `channel ONLINE`, `status CONFIRMED`, `paymentStatus CREDIT`, `paidCents = 0`, no PENDING `receipt_evidences`, not pay-in-store (`holdExpiresAt IS NULL`), `customerId` not null, and `confirmedAt >= <release cutoff>` (**DECISION D3**).
- **Schedule:** a sweep, the same pattern as `sale-hold-sweep` (`@Interval`, SKIP LOCKED, re-check before enqueueing). It uses new columns on Sale: `paymentReminderStage` (0 = none, 1 = AFTER_ORDER sent, 2 = BEFORE_DUE sent).
  - **AFTER_ORDER:** due at `confirmedAt + 3h`, stage 0 → 1.
  - **BEFORE_DUE:** due at `paymentDueAt - 24h`, stage → 2. If AFTER_ORDER was never sent because its time already passed, only BEFORE_DUE is sent: never more than two reminders, never a burst.
  - A paid or cancelled sale is skipped. An item already enqueued is never retracted; the bot re-checks before sending.
- **Feed item:** type `sale.payment_reminder`, `saleId` set, `requestId` null. Payload `{saleId, folio, totalCents, dueAt, conversationRef, kind: 'AFTER_ORDER'|'BEFORE_DUE'}`.
  - `conversationRef` is resolved at enqueue time like pickup reminders: null when the customer has no conversation or more than one.
  - Added to `SALE_FEED_TYPES`; no deferred outcomes.
  - New index: `UNIQUE (tenantId, saleId, type, (payload->>'kind')) WHERE type = 'sale.payment_reminder'`.
- **Bot read before sending:** `GET /chatbot-api/checkouts/status` (and order history) gains `paymentDueAt` and `paymentState: 'PENDING'|'RECEIPT_PENDING'|'PAID'|'CANCELED'`. The bot ACKs `STALE` when it is no longer PENDING.
- **Per-tenant switch:** `ChatbotAttentionSettings.paymentRemindersEnabled` (**DECISION D2**).

### Exact wire contract (v0.3, sent to the chatbot in reply to 3ac4cb3a)
Feed item `sale.payment_reminder`, same envelope as `sale.pickup_*`: `requestId: null`, top-level `saleId`, `type`, `deliveryId`, cursor fields.

```ts
payload: {
  saleId: string;             // uuid, equals the top-level saleId
  folio: string | null;       // null only if the sale has no folio (bot sales normally have one)
  totalCents: number;         // integer
  dueAt: string;              // ISO-8601 UTC = Sale.paymentDueAt; never null (candidates require it)
  conversationRef: string | null; // resolved at enqueue like pickup; null = bot uses its own mapping or ACKs STALE
  kind: 'AFTER_ORDER' | 'BEFORE_DUE';
}
```

- No version field: dedup is `(tenantId, saleId, type, payload->>'kind')`, so at most one item per kind per sale.
- ACK outcomes: `PROVIDER_ACCEPTED` (with providerMessageId), `DELIVERY_UNKNOWN` or `STALE`. Deferred outcomes are rejected with 400, as for every sale item. Outside the 24 h window, AFTER_ORDER is ACKed `STALE`; BEFORE_DUE uses the template, so it needs no deferral.

`GET /chatbot-api/checkouts/status`: on `status: 'succeeded'` only, two additive top-level fields next to `hold`:
- `paymentDueAt: string | null`: ISO, null for sales confirmed before the release or pay-in-store sales.
- `paymentState: 'PENDING' | 'RECEIPT_PENDING' | 'PARTIALLY_PAID' | 'PAID' | 'CANCELED'`: live read.

Order history: per order (each `OrderHistoryResponse` row), the same two fields at the top level of the order, with the same types. `paymentState` precedence: CANCELED > PAID > PARTIALLY_PAID > RECEIPT_PENDING > PENDING. The bot sends a reminder only when it is `PENDING`.

### Owner decisions (2026-12-08)
- **D1, owner choice «Plazo corto por sucursal (Recomendado)».**
  - Each branch has `ChatbotAttentionSettings.paymentDeadlineHours`, default 48.
  - On confirm, a bot sale stores `paymentDueAt = confirmedAt + paymentDeadlineHours`. It is a new column, separate from the 15-day credit `dueDate`, which is unchanged.
  - BEFORE_DUE fires at `paymentDueAt - 24h`. When the deadline is 24 h or less, only AFTER_ORDER fires.
  - `dueAt` in the feed and the template's {{3}} = `paymentDueAt`.
- **D2, owner choice «Apagados; los prendo yo (Recomendado)».** `paymentRemindersEnabled` defaults to false; the owner turns it on per branch.
- **D3, owner choice «Solo los nuevos (Recomendado)».** Only sales that have `paymentDueAt` are candidates, i.e. sales confirmed after the release. Existing pending orders never get reminders.

### Deploy order (S25)
1. The bot accepts `sale.payment_reminder` (feed decision migration) and ships its STALE re-check.
2. The backend deploys the columns, index, sweep and read fields, with the switch off.
3. The owner turns the switch on per branch.

### Implementation status (S25)
Implemented on feat/payment-reminders (local, not pushed, not deployed):
- Migration `20261220000000_payment_reminders`: `Sale.paymentDueAt`, `Sale.paymentReminderStage`, `ChatbotAttentionSettings.paymentDeadlineHours` (48, CHECK 1..720) and `paymentRemindersEnabled` (false), the partial unique index on `(tenantId, saleId, type, payload->>'kind')` and the sweep index `sales_payment_reminder_due_idx`.
- The sweep runs on the hold sweep's 30 s clock (`SaleHoldSweepScheduler.poll`), with its own store and pure planner (`src/sales/domain/payment-reminder.ts`).
- Deviation from the v0.3 text: deferred outcomes on `sale.payment_reminder` answer **422 `OUTCOME_NOT_ALLOWED`**, the code every sale item already returns (pay-in-store contract), not 400.
- Gap-filling rule: once `paymentDueAt` has passed, no reminder is sent (the row closes at stage 2).
