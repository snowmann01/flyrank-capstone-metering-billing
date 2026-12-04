const { HttpError } = require("../errors");
const { hashApiKey } = require("../security");
const tenantsRepo = require("../repositories/tenants");

// Express 5 forwards rejected promises to the error handler by itself; this keeps the intent explicit.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Identifies the tenant from the X-API-Key header (we only ever compare hashes).
function createAuth({ pool }) {
  return asyncHandler(async (req, res, next) => {
    const key = req.get("x-api-key");
    if (!key) throw new HttpError(401, "Missing or invalid API key", "unauthorized");

    const tenant = await tenantsRepo.findByApiKeyHash(pool, hashApiKey(key));
    if (!tenant) throw new HttpError(401, "Missing or invalid API key", "unauthorized");

    req.tenant = tenant;
    next();
  });
}

function notFound(req, res, next) {
  next(new HttpError(404, "Route not found", "not_found"));
}

// Every error leaves as JSON. Nothing sensitive (headers, bodies, keys) is ever logged here.
function errorHandler(err, req, res, next) {
  if (err instanceof HttpError) {
    if (err.headers) res.set(err.headers);
    const body = { error: err.message, code: err.code };
    if (err.details) body.details = err.details;
    return res.status(err.status).json(body);
  }
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Request body is not valid JSON", code: "invalid_json" });
  }
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large", code: "payload_too_large" });
  }
  console.error("Unhandled error:", err.message);
  res.status(500).json({ error: "Internal server error", code: "internal_error" });
}

module.exports = { asyncHandler, createAuth, notFound, errorHandler };
