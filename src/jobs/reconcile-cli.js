const Stripe = require("stripe");
const config = require("../config");
const { createPool } = require("../db/pool");
const { reconcile } = require("./reconcile");

const pool = createPool(config.databaseUrl);
const stripe = new Stripe(config.stripe.secretKey);

reconcile({ pool, stripe })
  .then((summary) => {
    console.log("Reconcile finished:", summary);
    return pool.end();
  })
  .catch((err) => {
    console.error("Reconcile crashed:", err.message);
    process.exit(1);
  });
