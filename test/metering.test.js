const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestApp, makeTenant, call } = require("./helpers");

let ctx;
test.before(async () => { ctx = await startTestApp(); });
test.after(async () => { await ctx.stop(); });

const BODY = { input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 500, reasoning_tokens: 300 };

const countEvents = async (tenantId) =>
  (await ctx.pool.query("SELECT count(*)::int AS n FROM usage_events WHERE tenant_id = $1", [tenantId])).rows[0].n;

test("PROBE 1: same request twice with one idempotency key -> exactly one usage record, identical response", async () => {
  const t = await makeTenant(ctx.pool);
  const first = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "order-1", body: BODY });
  const second = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "order-1", body: BODY });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json, "the retry mirrors the first response");
  assert.equal(second.headers.get("idempotent-replayed"), "true");
  assert.equal(first.headers.get("idempotent-replayed"), null);

  // 1 api_call event + 1 ai_tokens event, NOT 2 + 2
  assert.equal(await countEvents(t.id), 2);

  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.usage.api_calls.used, 1);
  assert.equal(usage.json.usage.ai_tokens.used, 3800);
});

test("five PARALLEL requests with the same key still produce exactly one usage record", async () => {
  const t = await makeTenant(ctx.pool);
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "parallel-1", body: BODY })
    )
  );
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(new Set(results.map((r) => r.json.request_id)).size, 1, "all five got the same stored response");
  assert.equal(await countEvents(t.id), 2);
});

test("different keys are different requests and are each counted", async () => {
  const t = await makeTenant(ctx.pool);
  await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "a", body: BODY });
  await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "b", body: BODY });
  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.usage.api_calls.used, 2);
});

test("same key with a DIFFERENT body is rejected with 422 and is not counted", async () => {
  const t = await makeTenant(ctx.pool);
  await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "reuse", body: BODY });
  const res = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "reuse", body: { input_tokens: 5 } });
  assert.equal(res.status, 422);
  assert.equal(res.json.code, "idempotency_key_reused");
  assert.equal(await countEvents(t.id), 2);
});

test("the same idempotency key on two DIFFERENT tenants is not a collision", async () => {
  const a = await makeTenant(ctx.pool);
  const b = await makeTenant(ctx.pool);
  const ra = await call(ctx.base, "POST", "/generate", { key: a.key, idempotencyKey: "shared", body: BODY });
  const rb = await call(ctx.base, "POST", "/generate", { key: b.key, idempotencyKey: "shared", body: BODY });
  assert.equal(ra.status, 200);
  assert.equal(rb.status, 200);
  assert.notEqual(ra.json.request_id, rb.json.request_id);
});

test("cost on /usage matches the pinned pricing rules", async () => {
  const t = await makeTenant(ctx.pool);
  await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "cost-1", body: BODY });
  const usage = await call(ctx.base, "GET", "/usage", { key: t.key });
  assert.equal(usage.json.cost.api_calls_nano_usd, 1000000);
  assert.equal(usage.json.cost.ai_tokens_nano_usd, 4400000);
  assert.equal(usage.json.cost.total_nano_usd, 5400000);
  assert.equal(usage.json.cost.total_usd, "0.005400000");
});

test("tenant isolation: tenant B never sees tenant A's usage", async () => {
  const a = await makeTenant(ctx.pool);
  const b = await makeTenant(ctx.pool);
  await call(ctx.base, "POST", "/generate", { key: a.key, idempotencyKey: "iso-1", body: BODY });
  const usageB = await call(ctx.base, "GET", "/usage", { key: b.key });
  assert.equal(usageB.json.usage.api_calls.used, 0);
  assert.equal(usageB.json.cost.total_nano_usd, 0);
});

test("usage for a past month is separate from the current month", async () => {
  const t = await makeTenant(ctx.pool);
  await ctx.pool.query(
    "INSERT INTO usage_events (tenant_id, type, quantity, cost_nano_usd, period) VALUES ($1,'api_call',500,0,'2020-01')",
    [t.id]
  );
  const current = await call(ctx.base, "GET", "/usage", { key: t.key });
  const past = await call(ctx.base, "GET", "/usage?period=2020-01", { key: t.key });
  assert.equal(current.json.usage.api_calls.used, 0);
  assert.equal(past.json.usage.api_calls.used, 500);
});

test("PROBE 2 support: input validation returns clean 4xx JSON, never a 500", async () => {
  const t = await makeTenant(ctx.pool);
  const noKey = await call(ctx.base, "POST", "/generate", { idempotencyKey: "x", body: BODY });
  assert.equal(noKey.status, 401);

  const badKey = await call(ctx.base, "POST", "/generate", { key: "nope", idempotencyKey: "x", body: BODY });
  assert.equal(badKey.status, 401);

  const noIdem = await call(ctx.base, "POST", "/generate", { key: t.key, body: BODY });
  assert.equal(noIdem.status, 400);
  assert.equal(noIdem.json.code, "idempotency_key_required");

  const negative = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "v1", body: { input_tokens: -5 } });
  assert.equal(negative.status, 400);
  assert.ok(negative.json.details.fields.input_tokens);

  const float = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "v2", body: { output_tokens: 1.5 } });
  assert.equal(float.status, 400);

  const text = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "v3", body: { output_tokens: "lots" } });
  assert.equal(text.status, 400);

  const huge = await call(ctx.base, "POST", "/generate", { key: t.key, idempotencyKey: "v4", body: { output_tokens: 999999999999 } });
  assert.equal(huge.status, 400);

  const badJson = await call(ctx.base, "POST", "/generate", {
    key: t.key, idempotencyKey: "v5", headers: { "content-type": "application/json" }, raw: "{not json",
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.code, "invalid_json");

  const tooBig = await call(ctx.base, "POST", "/generate", {
    key: t.key, idempotencyKey: "v6", body: { padding: "x".repeat(200 * 1024) },
  });
  assert.equal(tooBig.status, 413);

  const badPeriod = await call(ctx.base, "GET", "/usage?period=december", { key: t.key });
  assert.equal(badPeriod.status, 400);

  // none of the rejected requests was metered
  assert.equal(await countEvents(t.id), 0);
});
