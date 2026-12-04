const Stripe = require("stripe");
const config = require("../src/config");
const { createPool } = require("../src/db/pool");
const { migrate } = require("../src/db/migrate");
const { createApp } = require("../src/http/app");
const { hashApiKey } = require("../src/security");

const WEBHOOK_SECRET = "whsec_unit_test_secret";
const realStripe = new Stripe("sk_test_unit_test_dummy");

// Test database: TEST_DATABASE_URL if set, otherwise DATABASE_URL.
async function startTestApp({ now } = {}) {
  const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL or DATABASE_URL to run the tests");

  const pool = createPool(url);
  await migrate(pool);
  await pool.query(
    "TRUNCATE usage_events, idempotency_keys, stripe_events, subscriptions, tenants RESTART IDENTITY CASCADE"
  );

  // Real signature verification, fake Checkout/subscription calls (no network, no Stripe account).
  const checkoutCalls = [];
  const remoteSubscriptions = {};
  const stripe = {
    webhooks: realStripe.webhooks,
    checkout: {
      sessions: {
        create: async (params) => {
          checkoutCalls.push(params);
          return { id: "cs_test_123", url: "https://checkout.stripe.test/cs_test_123" };
        },
      },
    },
    subscriptions: {
      retrieve: async (id) => {
        if (remoteSubscriptions[id] instanceof Error) throw remoteSubscriptions[id];
        return remoteSubscriptions[id];
      },
    },
  };

  const testConfig = {
    ...config,
    stripe: { ...config.stripe, secretKey: "sk_test_unit_test_dummy", webhookSecret: WEBHOOK_SECRET, proPriceId: "price_test_pro" },
  };

  const app = createApp({ pool, config: testConfig, stripe, now });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    pool,
    base,
    config: testConfig,
    stripe,
    checkoutCalls,
    remoteSubscriptions,
    async stop() {
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
    },
  };
}

async function makeTenant(pool, { name = "Test Tenant", plan = "free", key } = {}) {
  const apiKey = key || `key-${Math.random().toString(36).slice(2)}`;
  const { rows } = await pool.query(
    "INSERT INTO tenants (name, api_key_hash, plan_id) VALUES ($1, $2, $3) RETURNING id",
    [name, hashApiKey(apiKey), plan]
  );
  return { id: rows[0].id, key: apiKey };
}

// Direct ledger insert, used to jump a tenant close to its limit without sending thousands of requests.
async function addUsage(pool, tenantId, type, quantity, period) {
  const p = period || new Date().toISOString().slice(0, 7);
  await pool.query(
    "INSERT INTO usage_events (tenant_id, type, quantity, cost_nano_usd, period) VALUES ($1, $2, $3, 0, $4)",
    [tenantId, type, quantity, p]
  );
}

async function call(base, method, path, { key, idempotencyKey, body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (key) h["x-api-key"] = key;
  if (idempotencyKey) h["idempotency-key"] = idempotencyKey;
  let payload = raw;
  if (body !== undefined) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

// Builds a Stripe-signed webhook request exactly like Stripe would.
async function postWebhook(base, event, { secret = WEBHOOK_SECRET, signature } = {}) {
  const payload = JSON.stringify(event);
  const header = signature || realStripe.webhooks.generateTestHeaderString({ payload, secret });
  const res = await fetch(`${base}/webhooks/stripe`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": header },
    body: payload,
  });
  return { status: res.status, json: await res.json() };
}

let counter = 0;
const evt = (type, object, created = 1700000000) => ({
  id: `evt_test_${++counter}`,
  object: "event",
  type,
  created,
  data: { object },
});

module.exports = { startTestApp, makeTenant, addUsage, call, postWebhook, evt, WEBHOOK_SECRET };
