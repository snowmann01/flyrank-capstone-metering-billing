const { nanoToUsd } = require("./pricing");
const { periodOf, nextPeriodStart } = require("./period");
const usageRepo = require("../repositories/usage");

// GET /usage: used / limit / remaining and cost for one billing month.
async function getUsage(db, tenant, { period, now = new Date() }) {
  const currentPeriod = periodOf(now);
  const selected = period || currentPeriod;
  const rolled = await usageRepo.rollup(db, tenant.id, selected);

  const row = (type, limit) => ({
    used: rolled[type].used,
    limit,
    remaining: Math.max(0, limit - rolled[type].used),
  });

  const apiCost = rolled.api_call.cost;
  const tokenCost = rolled.ai_tokens.cost;

  return {
    tenant: { id: tenant.id, name: tenant.name },
    plan: { id: tenant.plan_id, name: tenant.plan_name, price_cents: tenant.price_cents },
    subscription_status: tenant.subscription_status,
    period: selected,
    quota_resets_at: selected === currentPeriod ? nextPeriodStart(now).toISOString() : null,
    usage: {
      api_calls: row("api_call", tenant.api_calls_limit),
      ai_tokens: row("ai_tokens", tenant.ai_tokens_limit),
    },
    cost: {
      api_calls_nano_usd: apiCost,
      ai_tokens_nano_usd: tokenCost,
      total_nano_usd: apiCost + tokenCost,
      total_usd: nanoToUsd(apiCost + tokenCost),
    },
  };
}

module.exports = { getUsage };
