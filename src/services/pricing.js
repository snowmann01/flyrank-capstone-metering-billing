// Pure functions: no database, no HTTP. Integers in, integers out.
const TOKEN_FIELDS = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens"];

// The four token categories are DISJOINT:
//   input_tokens         fresh (non-cached) prompt tokens
//   cached_input_tokens  prompt tokens served from the provider's cache
//   output_tokens        visible answer tokens
//   reasoning_tokens     hidden "thinking" tokens
function totalTokens(tokens) {
  return TOKEN_FIELDS.reduce((sum, field) => sum + (tokens[field] || 0), 0);
}

// Each category is priced separately and then summed. They are never added together first.
//   - cached input is billed at the cheaper cached rate
//   - reasoning tokens are billed at the OUTPUT rate
function tokenCostNano(tokens, rates) {
  const freshInput = (tokens.input_tokens || 0) * rates.input;
  const cachedInput = (tokens.cached_input_tokens || 0) * rates.cachedInput;
  const outputAndReasoning = ((tokens.output_tokens || 0) + (tokens.reasoning_tokens || 0)) * rates.output;
  return freshInput + cachedInput + outputAndReasoning;
}

// Exact decimal string from integer nano-dollars (no floating point involved).
function nanoToUsd(nano) {
  const sign = nano < 0 ? "-" : "";
  const abs = Math.abs(nano);
  const whole = Math.floor(abs / 1e9);
  const fraction = String(abs % 1e9).padStart(9, "0");
  return `${sign}${whole}.${fraction}`;
}

module.exports = { TOKEN_FIELDS, totalTokens, tokenCostNano, nanoToUsd };
