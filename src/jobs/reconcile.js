const subscriptionsRepo = require("../repositories/subscriptions");
const tenantsRepo = require("../repositories/tenants");
const { mapStripeStatus } = require("../services/billing");

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultAlert = (message) => console.error(`[ALERT] ${message}`);

// Background job: compare our subscription mirror with Stripe's own view and fix any drift
// (for example a webhook that never arrived). Each Stripe call is retried with backoff;
// when retries run out we raise an alert instead of silently skipping.
async function reconcile({ pool, stripe, retries = 3, sleep = defaultSleep, alert = defaultAlert }) {
  const summary = { checked: 0, fixed: 0, failed: 0 };
  const rows = await subscriptionsRepo.listWithStripeId(pool);

  for (const row of rows) {
    summary.checked += 1;

    let remote;
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        remote = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < retries) await sleep(200 * 2 ** (attempt - 1));
      }
    }
    if (lastError) {
      summary.failed += 1;
      alert(`Reconcile failed for subscription ${row.stripe_subscription_id} after ${retries} attempts: ${lastError.message}`);
      continue;
    }

    const mapped = mapStripeStatus(remote.status);
    if (!mapped) continue;

    if (mapped.status !== row.status || mapped.planId !== row.plan_id) {
      await subscriptionsRepo.upsertFromStripe(pool, {
        tenantId: row.tenant_id,
        subscriptionId: row.stripe_subscription_id,
        status: mapped.status,
        eventCreated: Math.floor(Date.now() / 1000),
      });
      await tenantsRepo.setPlan(pool, row.tenant_id, mapped.planId);
      summary.fixed += 1;
      console.log(`Reconcile: fixed drift for tenant ${row.tenant_id} (${row.status} -> ${mapped.status})`);
    }
  }
  return summary;
}

module.exports = { reconcile };
