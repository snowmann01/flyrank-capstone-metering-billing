# flyrank-capstone-metering-billing

A **usage metering and billing engine**: it counts what each customer (tenant) uses, enforces plan quotas,
calculates cost (including AI-token pricing rules) and keeps each tenant's plan in sync with **Stripe in test mode**.

* Node.js + Express 5, PostgreSQL 16, Docker Compose
* Exactly-once metering with idempotency keys (safe under retries and parallel requests)
* Exact money math (integer nano-dollars, never floats)
* Signature-verified, deduplicated, out-of-order-safe Stripe webhooks

## Architecture

```
Client ──POST /generate (X-API-Key, Idempotency-Key)──▶ HTTP layer  (auth, validation)
                                                           │
                                                           ▼
                                                    MeterService.recordGenerate   ── one DB transaction ──┐
                                                      1. advisory lock per tenant                          │
                                                      2. key seen before?  ─yes─▶ replay stored response   │
                                                      3. quota: used + requested <= limit ?                │
                                                           no ─▶ 402 (Free / past due)  or  429 (Pro)      │
                                                      4. price it (integer nano-USD)                       │
                                                      5. INSERT idempotency key + usage_events ────────────┘
Client ──GET /usage──▶ rollup(usage_events) ──▶ { used, limit, remaining, cost }

Stripe Checkout (test mode) ──▶ subscription created
Stripe ──signed webhook──▶ POST /webhooks/stripe
                              1. verify signature (forged ─▶ 400, nothing changes)
                              2. INSERT stripe_events(id)  (replay ─▶ "duplicate", ignored)
                              3. update subscriptions + tenants.plan_id  (stale event ─▶ ignored)

Background job: reconcile  ── compares our subscriptions with Stripe, fixes drift, retries + alerts
```

Layers: `src/http` (routes/middleware) → `src/services` (logic, no SQL) → `src/repositories` (all SQL) → Postgres.
Design details: [docs/design.md](docs/design.md).

## Quick start (one command)

Requires Docker Desktop.

```bash
cp .env.example .env          # Windows cmd: copy .env.example .env
docker compose up --build
```

The container applies the migration and seeds two demo tenants automatically, then listens on http://localhost:3000.
(Re-run the seed any time with `docker compose exec api npm run seed`; it is idempotent.)

Demo API keys (public demo values created by the seed, not secrets):

| Key | Tenant | Plan |
|---|---|---|
| `demo-key-acme` | Acme | Free |
| `demo-key-globex` | Globex | Pro |

```bash
# health
curl http://localhost:3000/health

# a billable request (simulated AI call). The same Idempotency-Key is only ever counted once.
curl -i -X POST http://localhost:3000/generate \
  -H "x-api-key: demo-key-acme" -H "Idempotency-Key: order-1" -H "Content-Type: application/json" \
  -d '{"input_tokens":1000,"cached_input_tokens":2000,"output_tokens":500,"reasoning_tokens":300}'

# usage + cost this month
curl http://localhost:3000/usage -H "x-api-key: demo-key-acme"
```

(On Windows `cmd`, wrap the JSON in double quotes and escape the inner ones: `-d "{\"output_tokens\":500}"`.)

### Run without Docker for the API (database still in Docker)

```bash
docker compose up -d db
# set DATABASE_URL=postgres://postgres:dev@localhost:5432/billing in .env
npm install
npm run migrate && npm run seed
npm start
```

## API reference

| Method | Path | Auth | Success | Errors |
|---|---|---|---|---|
| GET | `/health` | none | 200 | 500 if the database is down |
| GET | `/plans` | none | 200 | |
| POST | `/generate` | `X-API-Key` + `Idempotency-Key` header | 200 (replay adds `Idempotent-Replayed: true`) | 400 validation, 401, 402, 422 key reused with a different body, 429 |
| GET | `/usage?period=YYYY-MM` | `X-API-Key` | 200 | 400 bad period, 401 |
| POST | `/billing/checkout` | `X-API-Key` | 201 `{checkout_url, session_id}` | 401, 409 already Pro, 502 Stripe error, 503 not configured |
| POST | `/webhooks/stripe` | `Stripe-Signature` | 200 `{received, result}` | 400 bad signature, 503 secret not configured |

All errors are JSON: `{ "error": "message", "code": "machine_code", "details": {...} }`.

`POST /generate` body (all optional integers, default 0, 0 to 10,000,000 each):
`input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_tokens`.

## Plans and quotas

| Plan | API calls / month | AI tokens / month | Monthly price |
|---|---|---|---|
| Free | 1,000 | 100,000 | $0 |
| Pro | 100,000 | 10,000,000 | $29 (Stripe price you create in test mode) |

Billing months are calendar months in UTC.

**Boundary rule:** a request is allowed when `used + requested <= limit`, checked for both usage types before anything is
written. At 999/1,000 calls the 1,000th call succeeds; the 1,001st is rejected. A rejected request is never metered.

| Situation | Status | Why |
|---|---|---|
| Free plan allowance used up | **402** `upgrade_required` | The fix is to pay (upgrade) |
| Pro plan allowance used up | **429** `quota_exceeded` + `Retry-After` | The fix is to wait for the monthly reset |
| Subscription `past_due` | **402** `payment_past_due` | The fix is to update the payment method |

## Pricing rules (pinned in `src/config.js`)

Unit: **nano-dollars** (1 USD = 1,000,000,000), stored as integers. Floats are never used for money.

| Item | Rate |
|---|---|
| API call | $0.001 |
| Fresh input token | $1.00 per 1M |
| Cached input token | $0.10 per 1M (10x cheaper) |
| Output token | $4.00 per 1M |
| Reasoning token | billed at the **output** rate |

The four token categories are disjoint and each is priced separately, then summed (they are never added together first).
Worked example: 1,000 fresh + 2,000 cached + 500 output + 300 reasoning = 1,000,000 + 200,000 + 3,200,000 = **4,400,000 nano-USD ($0.0044)**.
The listed prices are example figures for this exercise, not a real provider's rates.

## Stripe (test mode only)

The app refuses to start with an `sk_live_` key. Without Stripe keys everything except checkout works; webhook handling
is covered by signed test events in the test suite.

1. Create a free account at stripe.com and switch the dashboard to **Test mode**.
2. Developers → API keys: copy the **secret key** (`sk_test_...`) into `.env` as `STRIPE_SECRET_KEY`.
3. Product catalogue: create a product "Pro" with a **recurring** monthly price and copy its id (`price_...`) into `STRIPE_PRO_PRICE_ID`.
4. Install the [Stripe CLI](https://docs.stripe.com/stripe-cli), run `stripe login`, then:
   ```bash
   stripe listen --forward-to localhost:3000/webhooks/stripe
   ```
   Copy the printed `whsec_...` into `.env` as `STRIPE_WEBHOOK_SECRET` and restart the API.
5. `POST /billing/checkout` with a tenant key, open the returned `checkout_url`, and pay with test card `4242 4242 4242 4242`
   (any future expiry, any CVC). The webhook flips the tenant to Pro; `GET /usage` then shows the Pro limits.

`stripe trigger checkout.session.completed` also delivers a signed event, but its fixture carries no tenant id, so the
service answers `ignored_unknown_tenant` (by design). Use the real Checkout flow for the full round trip.

## Tests

```bash
docker compose up -d db
# test database (once):  docker compose exec db psql -U postgres -c "CREATE DATABASE billing_test;"
TEST_DATABASE_URL=postgres://postgres:dev@localhost:5432/billing_test npm test
```

38 tests cover pricing rules, idempotency (including parallel retries), quota boundaries and the parallel race,
validation, tenant isolation, webhook signature/dedup/out-of-order handling and the reconcile job.
The tests TRUNCATE tables, so always point them at a separate test database.

## Background job

`src/jobs/reconcile.js` compares each stored subscription with Stripe's own view, fixes drift (for example a missed
webhook), retries failed Stripe calls with backoff and raises an alert when retries run out.
Run it with `npm run reconcile`, or set `RECONCILE_INTERVAL_MINUTES` to run it inside the server.

## Limitations (honest list)

* Single dummy billable endpoint; no invoices, proration or overage billing (out of scope).
* Authentication is a simple API key per tenant (hashed); there is no user management or key rotation.
* Billing months are UTC calendar months; plan limits shown for past periods use the tenant's *current* plan.
* The reconcile job uses a simplified plan mapping (`active/trialing` = Pro, `past_due/unpaid` = Pro but blocked, `canceled` = Free).
* Money fits JS safe integers (about $9 million of cost per counter), which is far above this project's limits.
