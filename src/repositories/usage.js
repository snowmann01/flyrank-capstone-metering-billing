// Sum of quantity and cost per usage type for one tenant and one billing month.
async function rollup(db, tenantId, period) {
  const { rows } = await db.query(
    `SELECT type, SUM(quantity)::bigint AS used, SUM(cost_nano_usd)::bigint AS cost
     FROM usage_events
     WHERE tenant_id = $1 AND period = $2
     GROUP BY type`,
    [tenantId, period]
  );
  const result = {
    api_call: { used: 0, cost: 0 },
    ai_tokens: { used: 0, cost: 0 },
  };
  for (const row of rows) result[row.type] = { used: row.used, cost: row.cost };
  return result;
}

async function insertEvent(db, e) {
  await db.query(
    `INSERT INTO usage_events
       (tenant_id, type, quantity, cost_nano_usd, period, idempotency_key_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [e.tenantId, e.type, e.quantity, e.costNanoUsd, e.period, e.idempotencyKeyId, e.metadata || {}]
  );
}

module.exports = { rollup, insertEvent };
