const { randomUUID } = require("crypto");
const { HttpError } = require("../errors");
const { totalTokens, tokenCostNano, nanoToUsd } = require("./pricing");
const { periodOf, nextPeriodStart } = require("./period");
const tenantsRepo = require("../repositories/tenants");
const usageRepo = require("../repositories/usage");
const idempotencyRepo = require("../repositories/idempotency");

// The heart of the system: record one billable request exactly once, or refuse it.
//
// Quota rule (documented in the README):
//   a request is allowed when  used + requested <= limit  (for EVERY usage type).
//   So at 999/1000 calls the 1000th call is allowed; the 1001st is rejected.
//
// Rejection codes:
//   402  Free plan allowance used up (the fix is to pay: upgrade) or subscription past due
//   429  Pro plan allowance used up (the fix is to wait for the monthly reset), with Retry-After
function createMeterService({ pool, config, now = () => new Date() }) {
  async function recordGenerate({ tenantId, idempotencyKey, fingerprint, tokens }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // One request at a time per tenant. This closes the race where two parallel requests
      // both read "999 used" and both get through.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tenantId]);

      // 1) Idempotency: have we already handled this key?
      const prior = await idempotencyRepo.find(client, tenantId, idempotencyKey);
      if (prior) {
        if (prior.request_fingerprint !== fingerprint) {
          throw new HttpError(
            422,
            "This Idempotency-Key was already used with a different request body",
            "idempotency_key_reused"
          );
        }
        await client.query("COMMIT");
        return { replayed: true, status: prior.response_status, body: prior.response_body };
      }

      // 2) Load the tenant fresh inside the transaction (a webhook may just have changed the plan)
      const tenant = await tenantsRepo.findById(client, tenantId);
      const date = now();
      const period = periodOf(date);

      if (tenant.subscription_status === "past_due") {
        throw new HttpError(
          402,
          "Payment required: your subscription payment is past due. Update your payment method to continue.",
          "payment_past_due"
        );
      }

      // 3) Quota check, for both usage types, before anything is written
      const current = await usageRepo.rollup(client, tenantId, period);
      const requested = { api_call: 1, ai_tokens: totalTokens(tokens) };
      const limits = { api_call: tenant.api_calls_limit, ai_tokens: tenant.ai_tokens_limit };

      const checks = {};
      const exceeded = [];
      for (const type of ["api_call", "ai_tokens"]) {
        checks[type] = { used: current[type].used, requested: requested[type], limit: limits[type] };
        if (current[type].used + requested[type] > limits[type]) exceeded.push(type);
      }

      if (exceeded.length > 0) {
        const label = { api_call: "API calls", ai_tokens: "AI tokens" };
        const first = exceeded[0];
        const c = checks[first];
        const detail = `${label[first]}: used ${c.used} of ${c.limit}, request needs ${c.requested}`;

        if (tenant.plan_id === "free") {
          throw new HttpError(
            402,
            `Quota exceeded on the Free plan (${detail}). Upgrade to Pro to continue.`,
            "upgrade_required",
            { period, quota: checks }
          );
        }
        const retryAfter = Math.max(1, Math.ceil((nextPeriodStart(date) - date) / 1000));
        throw new HttpError(
          429,
          `Monthly quota exceeded (${detail}). It resets at the start of next month.`,
          "quota_exceeded",
          { period, quota: checks },
          { "Retry-After": String(retryAfter) }
        );
      }

      // 4) Price it (integers only)
      const apiCallCost = config.pricing.apiCallNanoUsd;
      const tokenCost = tokenCostNano(tokens, config.pricing.tokenNanoUsd);
      const totalCost = apiCallCost + tokenCost;

      const body = {
        request_id: randomUUID(),
        output: "(simulated model output)",
        period,
        usage: {
          api_calls: 1,
          tokens: { ...tokens, total: requested.ai_tokens },
        },
        cost: {
          api_call_nano_usd: apiCallCost,
          ai_tokens_nano_usd: tokenCost,
          total_nano_usd: totalCost,
          total_usd: nanoToUsd(totalCost),
        },
        remaining: {
          api_calls: limits.api_call - current.api_call.used - 1,
          ai_tokens: limits.ai_tokens - current.ai_tokens.used - requested.ai_tokens,
        },
      };

      // 5) Write the idempotency record and the usage events in the same transaction
      const keyId = await idempotencyRepo.insert(client, {
        tenantId,
        key: idempotencyKey,
        fingerprint,
        status: 200,
        body,
      });

      await usageRepo.insertEvent(client, {
        tenantId,
        type: "api_call",
        quantity: 1,
        costNanoUsd: apiCallCost,
        period,
        idempotencyKeyId: keyId,
      });
      if (requested.ai_tokens > 0) {
        await usageRepo.insertEvent(client, {
          tenantId,
          type: "ai_tokens",
          quantity: requested.ai_tokens,
          costNanoUsd: tokenCost,
          period,
          idempotencyKeyId: keyId,
          metadata: tokens,
        });
      }

      await client.query("COMMIT");
      return { replayed: false, status: 200, body };
    } catch (err) {
      await client.query("ROLLBACK");
      if (err.code === "23505") {
        throw new HttpError(409, "A request with this Idempotency-Key is already being processed", "idempotency_conflict");
      }
      throw err;
    } finally {
      client.release();
    }
  }

  return { recordGenerate };
}

module.exports = { createMeterService };
