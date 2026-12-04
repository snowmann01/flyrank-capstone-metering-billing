const { hashApiKey } = require("../security");

// Demo tenants. These keys are public demo values (documented in the README), not secrets.
const DEMO_TENANTS = [
  { name: "Acme (Free plan)", apiKey: "demo-key-acme", planId: "free" },
  { name: "Globex (Pro plan)", apiKey: "demo-key-globex", planId: "pro" },
];

async function seed(pool) {
  for (const t of DEMO_TENANTS) {
    await pool.query(
      `INSERT INTO tenants (name, api_key_hash, plan_id) VALUES ($1, $2, $3)
       ON CONFLICT (api_key_hash) DO NOTHING`,
      [t.name, hashApiKey(t.apiKey), t.planId]
    );
  }
}

module.exports = { seed, DEMO_TENANTS };

if (require.main === module) {
  const config = require("../config");
  const { createPool } = require("./pool");
  const pool = createPool(config.databaseUrl);
  seed(pool)
    .then(() => {
      console.log("Seeded demo tenants: demo-key-acme (free), demo-key-globex (pro)");
      return pool.end();
    })
    .catch((err) => {
      console.error("Seed failed:", err.message);
      process.exit(1);
    });
}
