# EVIDENCE

One proof per requirement. Everything below was produced by running the real code against a real PostgreSQL 16 database
(test run: `npm test`; live run: server + `curl` + `psql`). Items marked **TODO (you)** need your own Stripe test keys / Docker and
must be pasted in before submitting.

---

## 1. Metering: a billable action creates exactly one usage event, even under retries

The same request is sent twice with `Idempotency-Key: order-1`. The second response is flagged `Idempotent-Replayed: true`,
has an identical body, and the ledger still has exactly one `api_call` and one `ai_tokens` row.

```
$ curl -i -X POST /generate  (Idempotency-Key: order-1)   <- first attempt
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8

{"request_id":"de48c19c-1022-43cb-ab6d-b08ddc9f9337","output":"(simulated model output)","period":"2026-12","usage":{"api_calls":1,"tokens":{"input_tokens":1000,"cached_input_tokens":2000,"output_tokens":500,"reasoning_tokens":300,"total":3800}},"cost":{"api_call_nano_usd":1000000,"ai_tokens_nano_usd":4400000,"total_nano_usd":5400000,"total_usd":"0.005400000"},"remaining":{"api_calls":999,"ai_tokens":96200}}


$ curl -i -X POST /generate  (Idempotency-Key: order-1)   <- network retry, SAME key (note Idempotent-Replayed and the identical body)
HTTP/1.1 200 OK
Idempotent-Replayed: true
Content-Type: application/json; charset=utf-8

{"request_id":"de48c19c-1022-43cb-ab6d-b08ddc9f9337","output":"(simulated model output)","period":"2026-12","usage":{"api_calls":1,"tokens":{"input_tokens":1000,"cached_input_tokens":2000,"output_tokens":500,"reasoning_tokens":300,"total":3800}},"cost":{"api_call_nano_usd":1000000,"ai_tokens_nano_usd":4400000,"total_nano_usd":5400000,"total_usd":"0.005400000"},"remaining":{"api_calls":999,"ai_tokens":96200}}


$ psql: SELECT type, quantity, cost_nano_usd FROM usage_events;   <- ONE api_call + ONE ai_tokens row, not two of each
   type    | quantity | cost_nano_usd 
-----------+----------+---------------
 api_call  |        1 |       1000000
 ai_tokens |     3800 |       4400000
(2 rows)

 idempotency_keys 
------------------
                1
(1 row)
```

Tests: `PROBE 1: same request twice with one idempotency key -> exactly one usage record, identical response`,
`five PARALLEL requests with the same key still produce exactly one usage record`,
`same key with a DIFFERENT body is rejected with 422 and is not counted`.

## 2. Proof that double-counting cannot happen

* Database level: `UNIQUE (tenant_id, key)` on `idempotency_keys` and `UNIQUE (idempotency_key_id, type)` on `usage_events`.
* Application level: a per-tenant `pg_advisory_xact_lock` serialises concurrent requests, so a parallel duplicate sees the first one's committed row.
* Test output (all pass): see section 11. The parallel test fires 5 simultaneous identical requests and asserts a single record and a single `request_id`.

## 3. Quota: usage is checked against the plan and over-limit requests are rejected

Free plan at 999/1000 calls: the 1000th call is allowed (exactly at the limit), the 1001st is rejected, and the rejected request is not counted.

## 4. Correct status codes and a message explaining why (402 / 429)

```
-- Acme (Free, limit 1000 calls) already used 1; add 998 more so it sits at 999:
$ curl -i /generate   <- the 1000th call (exactly at the limit: ALLOWED)
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8

{"request_id":"b415200a-3618-407c-ab27-1f100cd382c1","output":"(simulated model output)","period":"2026-12","usage":{"api_calls":1,"tokens":{"input_tokens":0,"cached_input_tokens":0,"output_tokens":0,"reasoning_tokens":0,"total":0}},"cost":{"api_call_nano_usd":1000000,"ai_tokens_nano_usd":0,"total_nano_usd":1000000,"total_usd":"0.001000000"},"remaining":{"api_calls":0,"ai_tokens":96200}}


$ curl -i /generate   <- the 1001st call (over the limit, Free plan: 402)
HTTP/1.1 402 Payment Required
Content-Type: application/json; charset=utf-8

{"error":"Quota exceeded on the Free plan (API calls: used 1000 of 1000, request needs 1). Upgrade to Pro to continue.","code":"upgrade_required","details":{"period":"2026-12","quota":{"api_call":{"used":1000,"requested":1,"limit":1000},"ai_tokens":{"used":3800,"requested":0,"limit":100000}}}}


-- Globex (Pro, limit 100000 calls) put at its limit:
$ curl -i /generate   <- Pro plan over its monthly quota (429 + Retry-After seconds until the 1st of next month)
HTTP/1.1 429 Too Many Requests
Retry-After: 2514776
Content-Type: application/json; charset=utf-8

{"error":"Monthly quota exceeded (API calls: used 100000 of 100000, request needs 1). It resets at the start of next month.","code":"quota_exceeded","details":{"period":"2026-12","quota":{"api_call":{"used":100000,"requested":1,"limit":100000},"ai_tokens":{"used":0,"requested":0,"limit":10000000}}}}
```

Tests: `PROBE 2 (boundary)`, `Pro plan exhausted -> 429 with a Retry-After header`,
`token quota boundary: exactly 100,000 tokens is allowed, one more token is rejected`,
`race condition: 10 parallel requests at 995/1000 -> exactly 5 succeed, the rest get 402`.

Input validation (never a 500):

```
$ curl -i -X POST /generate with no Idempotency-Key
HTTP/1.1 400 Bad Request
{"error":"Idempotency-Key header is required","code":"idempotency_key_required"}
$ curl -i -X POST /generate with output_tokens = -5
HTTP/1.1 400 Bad Request
{"error":"Invalid request body","code":"validation_error","details":{"fields":{"output_tokens":"must be an integer between 0 and 10000000"}}}
$ curl -i -X POST /generate with broken JSON
HTTP/1.1 400 Bad Request
{"error":"Request body is not valid JSON","code":"invalid_json"}
$ curl -i -X POST /generate with a 200 KB body
HTTP/1.1 413 Payload Too Large
{"error":"Request body is too large","code":"payload_too_large"}
$ curl -i /usage with no API key
HTTP/1.1 401 Unauthorized
{"error":"Missing or invalid API key","code":"unauthorized"}
```

## 5. Monthly usage rolls up into a cost figure per tenant

```
$ curl -s /usage  (Acme, Free plan)
{
    "tenant": {
        "id": "56ed4284-a20f-4e30-bb3a-1d91cad2d86c",
        "name": "Acme (Free plan)"
    },
    "plan": {
        "id": "free",
        "name": "Free",
        "price_cents": 0
    },
    "subscription_status": "none",
    "period": "2026-12",
    "quota_resets_at": "2027-01-01T00:00:00.000Z",
    "usage": {
        "api_calls": {
            "used": 1,
            "limit": 1000,
            "remaining": 999
        },
        "ai_tokens": {
            "used": 3800,
            "limit": 100000,
            "remaining": 96200
        }
    },
    "cost": {
        "api_calls_nano_usd": 1000000,
        "ai_tokens_nano_usd": 4400000,
        "total_nano_usd": 5400000,
        "total_usd": "0.005400000"
    }
}
```

## 6. AI-token pricing handles cached input, reasoning tokens and output

Rates (from `src/config.js`): fresh input 1,000 / cached input 100 / output 4,000 nano-USD per token; reasoning tokens use the output rate.
Request `1000 fresh + 2000 cached + 500 output + 300 reasoning` = 1000x1000 + 2000x100 + (500+300)x4000 = **4,400,000 nano-USD**,
which is exactly the `ai_tokens_nano_usd` value shown in sections 1 and 5.

Tests: `worked example`, `cached input tokens are cheaper than fresh input tokens`,
`reasoning tokens are billed at the OUTPUT rate`, `categories are priced separately, never summed first`,
`money is exact integers`.

## 7. Pricing constants are pinned in config, with proof of correct totals

`src/config.js` -> `pricing.tokenNanoUsd = { input: 1000, cachedInput: 100, output: 4000 }`, `pricing.apiCallNanoUsd = 1000000`.
Test `pinned rates are exactly the documented constants` fails if anyone changes them. Totals: section 6.

## 8. Subscription checkout works end-to-end in Stripe test mode

Automated (no Stripe account needed): test `checkout: creates a Stripe session carrying the tenant id, and returns the hosted URL`
asserts `mode: subscription`, `client_reference_id` = tenant id, `subscription_data.metadata.tenant_id` and the Pro price id.


## 9. Webhooks verify signatures, ignore duplicates and update plan/status

Live run: forged signature and missing signature give 400 and change nothing; a genuine signed event flips Free to Pro;
the same event replayed is ignored, and `stripe_events` holds one row.

```
-- Acme before the webhook:
plan = free | api_calls limit = 1000

$ curl -i /webhooks/stripe   <- FORGED (signed with the wrong secret)
HTTP/1.1 400 Bad Request
Content-Type: application/json; charset=utf-8

{"error":"Invalid webhook signature","code":"invalid_signature"}


$ curl -i /webhooks/stripe   <- no signature header at all
HTTP/1.1 400 Bad Request
Content-Type: application/json; charset=utf-8

{"error":"Invalid webhook signature","code":"invalid_signature"}


-- still Free after the forgeries:
plan = free

$ curl -i /webhooks/stripe   <- genuine, correctly signed checkout.session.completed
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8

{"received":true,"result":"processed"}


-- Acme after the webhook:
plan = pro | status = active | api_calls limit = 100000 | ai_tokens limit = 10000000

$ curl -i /webhooks/stripe   <- the SAME event replayed (Stripe retries do this)
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8

{"received":true,"result":"duplicate"}


     id     |            type            
------------+----------------------------
 evt_demo_1 | checkout.session.completed
(1 row)

 status | stripe_subscription_id 
--------+------------------------
 active | sub_demo
(1 row)
```

Tests: `PROBE 4a/4b/4c`, `the same event delivered 5 times in parallel is processed once`,
`customer.subscription.deleted flips the tenant back to Free`, `customer.subscription.updated: past_due ...`,
`out-of-order delivery: an OLDER event arriving late does not undo a newer one`.

## 10. Data model: tenants, plans, subscriptions, usage events; customer data isolated per tenant

```
               List of relations
 Schema |       Name        | Type  |  Owner   
--------+-------------------+-------+----------
 public | idempotency_keys  | table | postgres
 public | plans             | table | postgres
 public | schema_migrations | table | postgres
 public | stripe_events     | table | postgres
 public | subscriptions     | table | postgres
 public | tenants           | table | postgres
 public | usage_events      | table | postgres
(7 rows)
```

Schema: `src/db/migrations/001_init.sql` (schema as a migration, index on `usage_events (tenant_id, period, type)`).
Isolation: every query on usage/idempotency data is filtered by `tenant_id`, and the tenant comes from the hashed API key, never from the request body.
Test: `tenant isolation: tenant B never sees tenant A's usage`; `the same idempotency key on two DIFFERENT tenants is not a collision`.

## 11. Full automated test run (38 tests, 0 failures)

```
PASS  test/helpers.js
PASS  PROBE 1: same request twice with one idempotency key -> exactly one usage record, identical response
PASS  five PARALLEL requests with the same key still produce exactly one usage record
PASS  different keys are different requests and are each counted
PASS  same key with a DIFFERENT body is rejected with 422 and is not counted
PASS  the same idempotency key on two DIFFERENT tenants is not a collision
PASS  cost on /usage matches the pinned pricing rules
PASS  tenant isolation: tenant B never sees tenant A's usage
PASS  usage for a past month is separate from the current month
PASS  PROBE 2 support: input validation returns clean 4xx JSON, never a 500
PASS  pinned rates are exactly the documented constants
PASS  worked example: 1000 fresh + 2000 cached + 500 output + 300 reasoning = 4,400,000 nano-USD
PASS  cached input tokens are cheaper than fresh input tokens
PASS  reasoning tokens are billed at the OUTPUT rate, not for free and not at the input rate
PASS  categories are priced separately, never summed first
PASS  money is exact integers (the classic float trap does not exist here)
PASS  nanoToUsd formats exactly
PASS  PROBE 2 (boundary): Free at 999/1000 calls -> the 1000th is ALLOWED, the 1001st gets 402
PASS  Pro plan exhausted -> 429 with a Retry-After header
PASS  token quota boundary: exactly 100,000 tokens is allowed, one more token is rejected
PASS  a request that needs more tokens than remain is rejected whole (nothing recorded)
PASS  a rejected request can be retried with the SAME key after upgrading (rejections are not stored)
PASS  past-due subscription -> 402 payment required
PASS  race condition: 10 parallel requests at 995/1000 -> exactly 5 succeed, the rest get 402
PASS  GET /usage shows limits, remaining and the reset date
PASS  reconcile fixes drift when a webhook was missed (Stripe says canceled, we still say Pro)
PASS  reconcile retries a failing Stripe call and raises an alert when retries run out
PASS  checkout: creates a Stripe session carrying the tenant id, and returns the hosted URL
PASS  checkout requires an API key
PASS  PROBE 3: signed checkout.session.completed flips the tenant Free -> Pro and /usage shows the new limits
PASS  PROBE 4a: forged webhook (bad signature) -> 400 and NOTHING changes
PASS  PROBE 4b: a validly signed event with TAMPERED body is rejected
PASS  PROBE 4c: replaying the same event twice is processed ONCE
PASS  the same event delivered 5 times in parallel is processed once
PASS  customer.subscription.deleted flips the tenant back to Free
PASS  customer.subscription.updated: past_due keeps Pro but blocks metering with 402
PASS  out-of-order delivery: an OLDER event arriving late does not undo a newer one
PASS  unknown tenant / unrelated event types are acknowledged (200) without changes
# tests 38
# pass 38
# fail 0
```

## 12. Submission pack and one-command run

* Required files present: `README.md`, `capstone.yaml`, `EVIDENCE.md`, `BUILDLOG.md`, `.env.example`, plus `LICENSE` and `docs/design.md`.
* `.env` is git-ignored; `.env.example` contains placeholders only.


## 13. Shared requirements checklist

| # | Requirement | Where |
|---|---|---|
| 1 | Layered architecture | `src/http` / `src/services` / `src/repositories` (SQL only in repositories) |
| 2 | Validation at the boundary | `src/services/validation.js`; section 4 transcript (400/401/413, never 500) |
| 3 | Background job with retries + alert | `src/jobs/reconcile.js`; tests `reconcile fixes drift ...`, `reconcile retries ... raises an alert` |
| 4 | Real persistence, migrations, indexes, isolated tenants | `001_init.sql`; section 10 |
| 5 | Idempotency | sections 1-2 |
| 6 | Secrets clean | `.env` ignored; API keys stored as SHA-256 hashes; errors never log headers/bodies; live Stripe keys refused at startup |
| 7 | AI cost tracked | token cost recorded per request in `usage_events.cost_nano_usd` (AI calls are simulated; no model is called) |
