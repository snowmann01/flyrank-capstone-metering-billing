const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestApp, makeTenant, addUsage, call } = require("./helpers");

let ctx;
test.before(async () => { ctx = await startTestApp(); });
test.after(async () => { await ctx.stop(); });

const gen = (t, idem, body = {}) =>
  call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: idem, body });

const eventCount = async (tenantId) =>
  (await ctx.pool.query("SELECT count(*)::int AS n FROM usage_events WHERE tenant_id = $1", [tenantId])).rows[0].n;

test("PROBE 2 (boundary): Free at 999/1000 calls -> the 1000th is ALLOWED, the 1001st gets 402", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await addUsage(ctx.pool, t.id, "api_call", 999);

  const atBoundary = await gen(t, "b-1000");
  assert.equal(atBoundary.status, 200);
  assert.equal(atBoundary.json.remaining.api_calls, 0);

  const over = await gen(t, "b-1001");
  assert.equal(over.status, 402);
  assert.equal(over.json.code, "upgrade_required");
  assert.match(over.json.error, /Quota exceeded on the Free plan/);
  assert.equal(over.json.details.quota.api_call.used, 1000);
  assert.equal(over.json.details.quota.api_call.limit, 1000);

  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.usage.api_calls.used, 1000, "the rejected request was NOT counted");
});

test("Pro plan exhausted -> 429 with a Retry-After header", async () => {
  const t = await makeTenant(ctx.pool, { plan: "pro" });
  await addUsage(ctx.pool, t.id, "api_call", 100000);

  const res = await gen(t, "pro-over");
  assert.equal(res.status, 429);
  assert.equal(res.json.code, "quota_exceeded");
  const retryAfter = Number(res.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0, "Retry-After is a positive number of seconds");
});

test("token quota boundary: exactly 100,000 tokens is allowed, one more token is rejected", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await addUsage(ctx.pool, t.id, "ai_tokens", 99990);

  const exact = await gen(t, "t-exact", { output_tokens: 10 }); // 99,990 + 10 = 100,000
  assert.equal(exact.status, 200);
  assert.equal(exact.json.remaining.ai_tokens, 0);

  const over = await gen(t, "t-over", { output_tokens: 1 });
  assert.equal(over.status, 402);
  assert.match(over.json.error, /AI tokens/);
});

test("a request that needs more tokens than remain is rejected whole (nothing recorded)", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await addUsage(ctx.pool, t.id, "ai_tokens", 99000);
  const before = await eventCount(t.id);

  const res = await gen(t, "too-big", { output_tokens: 5000 });
  assert.equal(res.status, 402);
  assert.equal(await eventCount(t.id), before, "not even the api_call event was written");
});

test("a rejected request can be retried with the SAME key after upgrading (rejections are not stored)", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await addUsage(ctx.pool, t.id, "api_call", 1000);

  const rejected = await gen(t, "after-upgrade");
  assert.equal(rejected.status, 402);

  await ctx.pool.query("UPDATE tenants SET plan_id = 'pro' WHERE id = $1", [t.id]);
  const retried = await gen(t, "after-upgrade");
  assert.equal(retried.status, 200);
});

test("past-due subscription -> 402 payment required", async () => {
  const t = await makeTenant(ctx.pool, { plan: "pro" });
  await ctx.pool.query(
    "INSERT INTO subscriptions (tenant_id, stripe_subscription_id, status, last_event_at) VALUES ($1, 'sub_pd', 'past_due', 1)",
    [t.id]
  );
  const res = await gen(t, "pd-1");
  assert.equal(res.status, 402);
  assert.equal(res.json.code, "payment_past_due");
});

test("race condition: 10 parallel requests at 995/1000 -> exactly 5 succeed, the rest get 402", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  await addUsage(ctx.pool, t.id, "api_call", 995);

  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => gen(t, `race-${i}`)));
  const ok = results.filter((r) => r.status === 200).length;
  const blocked = results.filter((r) => r.status === 402).length;
  assert.equal(ok, 5);
  assert.equal(blocked, 5);

  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.usage.api_calls.used, 1000, "never overshoots the limit");
});

test("GET /usage shows limits, remaining and the reset date", async () => {
  const t = await makeTenant(ctx.pool, { plan: "free" });
  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.plan.id, "free");
  assert.equal(usage.json.usage.api_calls.limit, 1000);
  assert.equal(usage.json.usage.ai_tokens.limit, 100000);
  assert.ok(usage.json.quota_resets_at);
});
