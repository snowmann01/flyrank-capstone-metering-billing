const express = require("express");
const { asyncHandler, createAuth, notFound, errorHandler } = require("./middleware");
const { createMeterService } = require("../services/meter");
const { createBillingService } = require("../services/billing");
const { getUsage } = require("../services/usageReport");
const { parseIdempotencyKey, parseGenerateBody, parsePeriod } = require("../services/validation");
const { fingerprint } = require("../security");

function createApp({ pool, config, stripe, now }) {
  const app = express();
  app.disable("x-powered-by");

  const auth = createAuth({ pool });
  const meter = createMeterService({ pool, config, now });
  const billing = createBillingService({ pool, stripe, config });

  // Stripe needs the RAW bytes to verify its signature, so this route is registered
  // BEFORE express.json() (which would parse and discard the raw body).
  app.post(
    "/webhooks/stripe",
    express.raw({ type: "application/json", limit: "1mb" }),
    asyncHandler(async (req, res) => {
      const result = await billing.handleWebhook(req.body, req.get("stripe-signature"));
      res.json({ received: true, result });
    })
  );

  app.use(express.json({ limit: "100kb" }));

  // ---- Public routes ----
  app.get("/health", asyncHandler(async (req, res) => {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  }));

  app.get("/plans", asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      "SELECT id, name, api_calls_limit, ai_tokens_limit, price_cents FROM plans ORDER BY price_cents"
    );
    res.json(rows);
  }));

  // ---- Authenticated routes ----
  // The one dummy billable endpoint: meter -> quota check -> cost.
  app.post("/generate", auth, asyncHandler(async (req, res) => {
    const idempotencyKey = parseIdempotencyKey(req.get("idempotency-key"));
    const tokens = parseGenerateBody(req.body, config.maxTokensPerRequest);

    const result = await meter.recordGenerate({
      tenantId: req.tenant.id,
      idempotencyKey,
      fingerprint: fingerprint(tokens),
      tokens,
    });

    if (result.replayed) res.set("Idempotent-Replayed", "true");
    res.status(result.status).json(result.body);
  }));

  app.get("/usage", auth, asyncHandler(async (req, res) => {
    const period = req.query.period === undefined ? undefined : parsePeriod(String(req.query.period));
    const report = await getUsage(pool, req.tenant, { period, now: now ? now() : new Date() });
    res.json(report);
  }));

  app.post("/billing/checkout", auth, asyncHandler(async (req, res) => {
    res.status(201).json(await billing.createCheckoutSession(req.tenant));
  }));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
