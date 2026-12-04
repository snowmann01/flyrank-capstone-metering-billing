const crypto = require("crypto");

// API keys are never stored; only their SHA-256 hash is.
const hashApiKey = (key) => crypto.createHash("sha256").update(key).digest("hex");

// Fingerprint of a request body, used to detect "same idempotency key, different request".
const fingerprint = (value) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

module.exports = { hashApiKey, fingerprint };
