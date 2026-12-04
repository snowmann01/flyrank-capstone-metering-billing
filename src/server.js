const Stripe = require("stripe");
const config = require("./config");
const { createPool } = require("./db/pool");
const { createApp } = require("./http/app");
const { reconcile } = require("./jobs/reconcile");

if (!config.databaseUrl) {
  console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
  process.exit(1);
}
// Safety rail: this project is test-mode only.
if (config.stripe.secretKey.startsWith("sk_live_")) {
  console.error("Refusing to start: live Stripe keys are not allowed in this project (test mode only).");
  process.exit(1);
}

const pool = createPool(config.databaseUrl);
// Webhook verification works without a real secret key; checkout needs one (checked in the service).
const stripe = new Stripe(config.stripe.secretKey || "sk_test_not_configured");
const app = createApp({ pool, config, stripe });

app.listen(config.port, () => {
  console.log(`Billing engine listening on http://localhost:${config.port}`);
});

if (config.reconcileIntervalMinutes > 0) {
  setInterval(() => {
    reconcile({ pool, stripe })
      .then((s) => console.log("Reconcile:", s))
      .catch((err) => console.error("[ALERT] Reconcile crashed:", err.message));
  }, config.reconcileIntervalMinutes * 60 * 1000);
}
