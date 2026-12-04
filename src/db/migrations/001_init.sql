-- Plans: reference data (limits live in the database, not in code)
CREATE TABLE plans (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  api_calls_limit  BIGINT NOT NULL CHECK (api_calls_limit >= 0),
  ai_tokens_limit  BIGINT NOT NULL CHECK (ai_tokens_limit >= 0),
  price_cents      INTEGER NOT NULL CHECK (price_cents >= 0)
);

INSERT INTO plans (id, name, api_calls_limit, ai_tokens_limit, price_cents) VALUES
  ('free', 'Free',   1000,   100000,   0),
  ('pro',  'Pro',  100000, 10000000, 2900);

-- Tenants: one row per customer organization. API keys are stored hashed.
CREATE TABLE tenants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  api_key_hash  TEXT NOT NULL UNIQUE,
  plan_id       TEXT NOT NULL DEFAULT 'free' REFERENCES plans(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Subscriptions: our mirror of the tenant's Stripe subscription (written only by verified webhooks)
CREATE TABLE subscriptions (
  id                      BIGSERIAL PRIMARY KEY,
  tenant_id               UUID NOT NULL UNIQUE REFERENCES tenants(id),
  stripe_customer_id      TEXT,
  stripe_subscription_id  TEXT UNIQUE,
  status                  TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  last_event_at           BIGINT,          -- Stripe event.created (epoch seconds) of the last applied event
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotency: one row per (tenant, key). The stored response is replayed on retries.
CREATE TABLE idempotency_keys (
  id                   BIGSERIAL PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  key                  TEXT NOT NULL,
  request_fingerprint  TEXT NOT NULL,
  response_status      INTEGER NOT NULL,
  response_body        JSON NOT NULL,   -- JSON (not JSONB) keeps the exact original text, so a retry mirrors byte for byte
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);

-- Usage events: the append-only ledger. Money is stored as integer nano-dollars (1 USD = 1,000,000,000).
CREATE TABLE usage_events (
  id                  BIGSERIAL PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  type                TEXT NOT NULL CHECK (type IN ('api_call', 'ai_tokens')),
  quantity            BIGINT NOT NULL CHECK (quantity > 0),
  cost_nano_usd       BIGINT NOT NULL CHECK (cost_nano_usd >= 0),
  period              CHAR(7) NOT NULL,    -- billing month, 'YYYY-MM' (UTC)
  idempotency_key_id  BIGINT REFERENCES idempotency_keys(id),
  metadata            JSONB NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (idempotency_key_id, type)        -- backstop: one request can never create two events of a type
);

-- The rollup / quota query filters by exactly these columns
CREATE INDEX usage_events_rollup_idx ON usage_events (tenant_id, period, type);

-- Processed Stripe webhook events (deduplication by Stripe's event id)
CREATE TABLE stripe_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
