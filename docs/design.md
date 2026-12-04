# Design document (Phase 1)

## Problem
A SaaS product must answer three questions per customer: **how much did they use, what does it cost,
and have they hit their plan limit?** This service meters usage, enforces quotas, calculates cost
(including AI-token pricing rules) and keeps each tenant's plan in sync with Stripe (test mode).

## Data model
| Table | Purpose | Key columns |
|---|---|---|
| `plans` | Reference data: limits and monthly price | `id` (free/pro), `api_calls_limit`, `ai_tokens_limit`, `price_cents` |
| `tenants` | One row per customer; API key stored as a SHA-256 hash | `id`, `api_key_hash` (unique), `plan_id` |
| `subscriptions` | Our mirror of the Stripe subscription, written only by verified webhooks | `tenant_id` (unique), `stripe_subscription_id`, `status`, `last_event_at` |
| `idempotency_keys` | One row per (tenant, key); stores the response so a retry can be replayed | `UNIQUE (tenant_id, key)`, `request_fingerprint`, `response_body` |
| `usage_events` | Append-only ledger of billable usage | `type`, `quantity`, `cost_nano_usd`, `period`, `UNIQUE (idempotency_key_id, type)` |
| `stripe_events` | Processed webhook event ids (deduplication) | `id` (primary key) |

Index: `usage_events (tenant_id, period, type)` serves the quota check and the monthly rollup.
Money is stored as integer **nano-dollars** (1 USD = 1,000,000,000), never floats.

## API surface
| Path | Auth | Purpose |
|---|---|---|
| `POST /generate` | `X-API-Key` + `Idempotency-Key` | The one dummy billable endpoint: meter, check quota, price |
| `GET /usage?period=YYYY-MM` | `X-API-Key` | used / limit / remaining and cost for a month |
| `POST /billing/checkout` | `X-API-Key` | Create a Stripe Checkout session (subscription, test mode) |
| `POST /webhooks/stripe` | `Stripe-Signature` | Signature-verified, deduplicated subscription sync |
| `GET /plans`, `GET /health` | none | Public reference data and a liveness check |

## Layers
`http/` (routes, middleware, validation of the HTTP shape) -> `services/` (metering, quotas, pricing, billing; no SQL, no Express)
-> `repositories/` (all SQL lives here) -> Postgres. `jobs/reconcile.js` is the background job.

## Key decisions
1. **Exactly-once metering:** `UNIQUE (tenant_id, key)` plus a stored response; a per-tenant Postgres advisory lock serialises
   concurrent requests so a quota can never be overshot by a race.
2. **Quota rule:** allowed when `used + requested <= limit`. At 999/1000 the 1000th call passes, the 1001st is rejected.
   Free plan exhausted -> **402** (the fix is to pay); Pro plan exhausted -> **429** with `Retry-After` (the fix is to wait for the reset).
   Past-due subscription -> **402**.
3. **Rejected requests are not metered and not stored**, so the same key can be retried after an upgrade.
4. **Pricing:** four disjoint token categories, each priced separately; cached input is 10x cheaper; reasoning tokens bill at the output rate.
5. **Stripe truth lives at Stripe:** the database changes only through verified webhooks; events are deduplicated by id and
   applied in the same transaction as the "seen" mark; stale (older) events are ignored using `event.created`.

## Explicit non-goals
Invoicing, proration, overage billing and real payments (Stripe test mode only). No frontend.
