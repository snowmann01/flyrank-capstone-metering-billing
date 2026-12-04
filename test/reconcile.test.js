const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestApp, makeTenant } = require("./helpers");
const { reconcile } = require("../src/jobs/reconcile");

let ctx;
test.before(async () => { ctx = await startTestApp(); });
test.after(async () => { await ctx.stop(); });

const noSleep = async () => {};

test("reconcile fixes drift when a webhook was missed (Stripe says canceled, we still say Pro)", async () => {
  const t = await makeTenant(ctx.pool, { plan: "pro" });
  await ctx.pool.query(
    "INSERT INTO subscriptions (tenant_id, stripe_subscription_id, status, last_event_at) VALUES ($1, 'sub_drift', 'active', 1)",
    [t.id]
  );
  ctx.remoteSubscriptions["sub_drift"] = { id: "sub_drift", status: "canceled" };

  const summary = await reconcile({ pool: ctx.pool, stripe: ctx.stripe, sleep: noSleep });
  assert.equal(summary.fixed, 1);

  const row = await ctx.pool.query("SELECT plan_id FROM tenants WHERE id = $1", [t.id]);
  assert.equal(row.rows[0].plan_id, "free");
});

test("reconcile retries a failing Stripe call and raises an alert when retries run out", async () => {
  const t = await makeTenant(ctx.pool, { plan: "pro" });
  await ctx.pool.query(
    "INSERT INTO subscriptions (tenant_id, stripe_subscription_id, status, last_event_at) VALUES ($1, 'sub_down', 'active', 1)",
    [t.id]
  );
  let attempts = 0;
  const stripe = { subscriptions: { retrieve: async () => { attempts += 1; throw new Error("Stripe unreachable"); } } };
  const alerts = [];

  const summary = await reconcile({
    pool: ctx.pool,
    stripe: { ...stripe },
    retries: 3,
    sleep: noSleep,
    alert: (m) => alerts.push(m),
  });

  assert.equal(attempts >= 3, true);
  assert.ok(summary.failed >= 1);
  assert.ok(alerts.some((m) => m.includes("sub_down")));
});
