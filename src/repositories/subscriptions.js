// Mirror a Stripe subscription state. The WHERE clause is the out-of-order guard:
// an event older than the last one we applied changes nothing (returns false).
async function upsertFromStripe(db, s) {
  const { rowCount } = await db.query(
    `INSERT INTO subscriptions
       (tenant_id, stripe_customer_id, stripe_subscription_id, status, last_event_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id) DO UPDATE SET
       stripe_customer_id     = COALESCE(EXCLUDED.stripe_customer_id, subscriptions.stripe_customer_id),
       stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, subscriptions.stripe_subscription_id),
       status                 = EXCLUDED.status,
       last_event_at          = EXCLUDED.last_event_at,
       updated_at             = now()
     WHERE subscriptions.last_event_at IS NULL OR subscriptions.last_event_at <= EXCLUDED.last_event_at`,
    [s.tenantId, s.customerId || null, s.subscriptionId || null, s.status, s.eventCreated]
  );
  return rowCount > 0;
}

async function findTenantIdByStripeSubscription(db, subscriptionId) {
  const { rows } = await db.query(
    "SELECT tenant_id FROM subscriptions WHERE stripe_subscription_id = $1",
    [subscriptionId]
  );
  return rows[0] && rows[0].tenant_id;
}

async function listWithStripeId(db) {
  const { rows } = await db.query(
    `SELECT s.tenant_id, s.stripe_subscription_id, s.status, t.plan_id
     FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
     WHERE s.stripe_subscription_id IS NOT NULL`
  );
  return rows;
}

module.exports = { upsertFromStripe, findTenantIdByStripeSubscription, listWithStripeId };
