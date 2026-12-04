async function find(db, tenantId, key) {
  const { rows } = await db.query(
    "SELECT * FROM idempotency_keys WHERE tenant_id = $1 AND key = $2",
    [tenantId, key]
  );
  return rows[0];
}

async function insert(db, { tenantId, key, fingerprint, status, body }) {
  const { rows } = await db.query(
    `INSERT INTO idempotency_keys (tenant_id, key, request_fingerprint, response_status, response_body)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [tenantId, key, fingerprint, status, body]
  );
  return rows[0].id;
}

module.exports = { find, insert };
