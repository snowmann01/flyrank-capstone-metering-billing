// A tenant together with its plan limits and subscription status, in one query.
const BASE = `
  SELECT t.id, t.name, t.plan_id,
         p.name AS plan_name, p.api_calls_limit, p.ai_tokens_limit, p.price_cents,
         COALESCE(s.status, 'none') AS subscription_status
  FROM tenants t
  JOIN plans p ON p.id = t.plan_id
  LEFT JOIN subscriptions s ON s.tenant_id = t.id`;

async function findByApiKeyHash(db, hash) {
  const { rows } = await db.query(`${BASE} WHERE t.api_key_hash = $1`, [hash]);
  return rows[0];
}

async function findById(db, id) {
  const { rows } = await db.query(`${BASE} WHERE t.id = $1`, [id]);
  return rows[0];
}

async function setPlan(db, tenantId, planId) {
  await db.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [tenantId, planId]);
}

async function exists(db, id) {
  const { rowCount } = await db.query("SELECT 1 FROM tenants WHERE id = $1", [id]);
  return rowCount > 0;
}

module.exports = { findByApiKeyHash, findById, setPlan, exists };
