require("dotenv").config({ quiet: true });

const int = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isNaN(n) ? fallback : n;
};

module.exports = {
  port: int(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL,

  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || "",
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
    proPriceId: process.env.STRIPE_PRO_PRICE_ID || "",
    successUrl: process.env.CHECKOUT_SUCCESS_URL || "http://localhost:3000/health",
    cancelUrl: process.env.CHECKOUT_CANCEL_URL || "http://localhost:3000/health",
  },

  // ---- Pinned pricing constants (integers only, never floats) ----
  // Unit: nano-dollars. 1 USD = 1,000,000,000 nano-USD, so $1 per 1M tokens = 1,000 nano-USD per token.
  pricing: {
    tokenNanoUsd: {
      input: 1000,       // $1.00 per 1M fresh input tokens
      cachedInput: 100,  // $0.10 per 1M cached input tokens (10x cheaper)
      output: 4000,      // $4.00 per 1M output tokens. Reasoning tokens are billed at THIS rate too.
    },
    apiCallNanoUsd: 1000000, // $0.001 per API call
  },

  maxTokensPerRequest: 10000000,
  reconcileIntervalMinutes: int(process.env.RECONCILE_INTERVAL_MINUTES, 0),
};
