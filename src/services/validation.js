const { HttpError } = require("../errors");
const { TOKEN_FIELDS } = require("./pricing");

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;

function parseIdempotencyKey(value) {
  if (typeof value !== "string" || value === "") {
    throw new HttpError(400, "Idempotency-Key header is required", "idempotency_key_required");
  }
  if (!KEY_PATTERN.test(value)) {
    throw new HttpError(
      400,
      "Idempotency-Key must be 1-255 characters: letters, digits, . _ : -",
      "idempotency_key_invalid"
    );
  }
  return value;
}

// Returns a clean object with exactly the four token fields, in a fixed order.
function parseGenerateBody(body, maxPerField) {
  const input = body === undefined ? {} : body;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Request body must be a JSON object", "invalid_body");
  }

  const tokens = {};
  const problems = {};
  for (const field of TOKEN_FIELDS) {
    const value = input[field] === undefined ? 0 : input[field];
    if (!Number.isInteger(value) || value < 0 || value > maxPerField) {
      problems[field] = `must be an integer between 0 and ${maxPerField}`;
    } else {
      tokens[field] = value;
    }
  }
  if (Object.keys(problems).length > 0) {
    throw new HttpError(400, "Invalid request body", "validation_error", { fields: problems });
  }
  return tokens;
}

const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function parsePeriod(value) {
  if (!PERIOD_PATTERN.test(value)) {
    throw new HttpError(400, "period must look like YYYY-MM, for example 2026-12", "invalid_period");
  }
  return value;
}

module.exports = { parseIdempotencyKey, parseGenerateBody, parsePeriod };
