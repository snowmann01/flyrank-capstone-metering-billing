const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestApp, makeTenant, call, postWebhook, evt } = require("./helpers");

let ctx;
test.before(async () => { ctx = await startTestApp(); });
test.after(async () => { await ctx.stop(); });

const planOf = async (tenantId) =>
  (await ctx.pool.query("SELECT plan_id FROM tenants WHERE id = $1", [tenantId])).rows[0].plan_id;

const checkoutCompleted = (tenantId, subId = "sub_1", created = 1700000000) =>
  evt("checkout.session.completed",
    { mode: "subscription", client_reference_id: tenantId, customer: "cus_1", subscription: subId, metadata: { tenant_id: tenantId } },
    created);

test("checkout: creates a Stripe session carrying the tenant id, and returns the hosted URL", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const res = await call(ctx.base, "POST", "/billing/checkout", { key: t.key });
  assert.equal(res.status, 201);
  assert.equal(res.json.checkout_url, "https://checkout.stripe.test/cs_test_123");

  const params = ctx.checkoutCalls.at(-1);
  assert.equal(params.mode, "subscription");
  assert.equal(params.client_reference_id, t.id);
  assert.equal(params.subscription_data.metadata.tenant_id, t.id);
  assert.equal(params.line_items[0].price, "price_test_pro");
});

test("checkout requires an API key", async () => {
  const res = await call(ctx.base, "POST", "/billing/checkout", {});
  assert.equal(res.status, 401);
});

test("PROBE 3: signed checkout.session.completed flips the tenant Free -> Pro and /usage shows the new limits", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const before = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(before.json.usage.api_calls.limit, 1000);

  const res = await postWebhook(ctx.base, checkoutCompleted(t.id));
  assert.equal(res.status, 200);
  assert.equal(res.json.result, "processed");

  const after = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(after.json.plan.id, "pro");
  assert.equal(after.json.subscription_status, "active");
  assert.equal(after.json.usage.api_calls.limit, 100000);
  assert.equal(after.json.usage.ai_tokens.limit, 10000000);
});

test("PROBE 4a: forged webhook (bad signature) -> 400 and NOTHING changes", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const forged = await postWebhook(ctx.base, checkoutCompleted(t.id), { secret: "whsec_attacker_guess" });
  assert.equal(forged.status, 400);
  assert.equal(forged.json.code, "invalid_signature");
  assert.equal(await planOf(t.id), "free");

  const noHeader = await fetch(`${ctx.base}/webhooks/stripe`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(checkoutCompleted(t.id)),
  });
  assert.equal(noHeader.status, 400);

  const garbage = await postWebhook(ctx.base, checkoutCompleted(t.id), { signature: "t=1,v1=deadbeef" });
  assert.equal(garbage.status, 400);

  assert.equal(await planOf(t.id), "free");

  // A rejected (unverified) event must not even be recorded as "seen"
  const event = checkoutCompleted(t.id);
  await postWebhook(ctx.base, event, { secret: "whsec_attacker_guess" });
  const seen = await ctx.pool.query("SELECT count(*)::int AS n FROM stripe_events WHERE id = $1", [event.id]);
  assert.equal(seen.rows[0].n, 0);
});

test("PROBE 4b: a validly signed event with TAMPERED body is rejected", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const real = checkoutCompleted(t.id);
  const Stripe = require("stripe");
  const header = new Stripe("sk_test_x").webhooks.generateTestHeaderString({
    payload: JSON.stringify(real), secret: require("./helpers").WEBHOOK_SECRET,
  });
  const tampered = { ...real, id: "evt_tampered" };
  const res = await fetch(`${ctx.base}/webhooks/stripe`, {
    method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: JSON.stringify(tampered),
  });
  assert.equal(res.status, 400);
  assert.equal(await planOf(t.id), "free");
});

test("PROBE 4c: replaying the same event twice is processed ONCE", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const event = checkoutCompleted(t.id, "sub_replay");

  const first = await postWebhook(ctx.base, event);
  assert.equal(first.json.result, "processed");
  assert.equal(await planOf(t.id), "pro");

  // Simulate an admin changing the plan back; a replay must NOT re-apply the old event.
  await ctx.pool.query("UPDATE tenants SET plan_id = 'free' WHERE id = $1", [t.id]);

  const second = await postWebhook(ctx.base, event);
  assert.equal(second.status, 200);
  assert.equal(second.json.result, "duplicate");
  assert.equal(await planOf(t.id), "free", "the replayed event had no effect");

  const rows = await ctx.pool.query("SELECT count(*)::int AS n FROM stripe_events WHERE id = $1", [event.id]);
  assert.equal(rows.rows[0].n, 1);
});

test("the same event delivered 5 times in parallel is processed once", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const event = checkoutCompleted(t.id, "sub_parallel");
  const results = await Promise.all(Array.from({ length: 5 }, () => postWebhook(ctx.base, event)));
  const processed = results.filter((r) => r.json.result === "processed").length;
  const duplicates = results.filter((r) => r.json.result === "duplicate").length;
  assert.equal(processed, 1);
  assert.equal(duplicates, 4);
});

test("customer.subscription.deleted flips the tenant back to Free", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await postWebhook(ctx.base, checkoutCompleted(t.id, "sub_cancel", 1700000000));
  assert.equal(await planOf(t.id), "pro");

  const res = await postWebhook(ctx.base, evt("customer.subscription.deleted",
    { id: "sub_cancel", customer: "cus_1", status: "canceled", metadata: { tenant_id: t.id } }, 1700000100));
  assert.equal(res.json.result, "processed");
  assert.equal(await planOf(t.id), "free");

  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.subscription_status, "canceled");
  assert.equal(usage.json.usage.api_calls.limit, 1000);
});

test("customer.subscription.updated: past_due keeps Pro but blocks metering with 402", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await postWebhook(ctx.base, checkoutCompleted(t.id, "sub_pd2", 1700000000));
  await postWebhook(ctx.base, evt("customer.subscription.updated",
    { id: "sub_pd2", customer: "cus_1", status: "past_due", metadata: { tenant_id: t.id } }, 1700000050));

  const res = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "pd-gen", body: {} });
  assert.equal(res.status, 402);
  assert.equal(res.json.code, "payment_past_due");
});

test("out-of-order delivery: an OLDER event arriving late does not undo a newer one", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await postWebhook(ctx.base, checkoutCompleted(t.id, "sub_order", 1700000000));
  await postWebhook(ctx.base, evt("customer.subscription.deleted",
    { id: "sub_order", customer: "cus_1", status: "canceled", metadata: { tenant_id: t.id } }, 1700001000));
  assert.equal(await planOf(t.id), "free");

  const late = await postWebhook(ctx.base, evt("customer.subscription.updated",
    { id: "sub_order", customer: "cus_1", status: "active", metadata: { tenant_id: t.id } }, 1700000500));
  assert.equal(late.json.result, "ignored_stale");
  assert.equal(await planOf(t.id), "free");
});

test("unknown tenant / unrelated event types are acknowledged (200) without changes", async () => {
  const unknown = await postWebhook(ctx.base, checkoutCompleted("00000000-0000-0000-0000-000000000000", "sub_x"));
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.result, "ignored_unknown_tenant");

  const notUuid = await postWebhook(ctx.base, checkoutCompleted("not-a-uuid", "sub_y"));
  assert.equal(notUuid.status, 200);

  const other = await postWebhook(ctx.base, evt("invoice.paid", { id: "in_1" }));
  assert.equal(other.status, 200);
  assert.equal(other.json.result, "ignored");
});
