const test = require("node:test");
const assert = require("node:assert/strict");
const { tokenCostNano, totalTokens, nanoToUsd } = require("../src/services/pricing");
const config = require("../src/config");

const rates = config.pricing.tokenNanoUsd;

test("pinned rates are exactly the documented constants", () => {
  assert.deepEqual(rates, { input: 1000, cachedInput: 100, output: 4000 });
});

test("worked example: 1000 fresh + 2000 cached + 500 output + 300 reasoning = 4,400,000 nano-USD", () => {
  const cost = tokenCostNano(
    { input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 500, reasoning_tokens: 300 },
    rates
  );
  // 1000*1000 + 2000*100 + (500+300)*4000 = 1,000,000 + 200,000 + 3,200,000
  assert.equal(cost, 4400000);
  assert.equal(nanoToUsd(cost), "0.004400000");
});

test("cached input tokens are cheaper than fresh input tokens", () => {
  const fresh = tokenCostNano({ input_tokens: 1000 }, rates);
  const cached = tokenCostNano({ cached_input_tokens: 1000 }, rates);
  assert.equal(fresh, 1000000);
  assert.equal(cached, 100000);
  assert.ok(cached < fresh);
});

test("reasoning tokens are billed at the OUTPUT rate, not for free and not at the input rate", () => {
  const reasoning = tokenCostNano({ reasoning_tokens: 100 }, rates);
  const output = tokenCostNano({ output_tokens: 100 }, rates);
  assert.equal(reasoning, output);
  assert.equal(reasoning, 400000);
});

test("categories are priced separately, never summed first", () => {
  const tokens = { input_tokens: 10, cached_input_tokens: 10, output_tokens: 10, reasoning_tokens: 10 };
  assert.equal(totalTokens(tokens), 40);
  const naive = totalTokens(tokens) * rates.input; // what a "just add them up" bug would charge
  assert.notEqual(tokenCostNano(tokens, rates), naive);
  assert.equal(tokenCostNano(tokens, rates), 10 * 1000 + 10 * 100 + 20 * 4000);
});

test("money is exact integers (the classic float trap does not exist here)", () => {
  assert.notEqual(0.1 + 0.2, 0.3); // JS floats are inexact...
  const cost = tokenCostNano({ input_tokens: 3 }, rates) + tokenCostNano({ input_tokens: 7 }, rates);
  assert.equal(cost, tokenCostNano({ input_tokens: 10 }, rates)); // ...integer nano-dollars are not
  assert.ok(Number.isInteger(cost));
});

test("nanoToUsd formats exactly", () => {
  assert.equal(nanoToUsd(0), "0.000000000");
  assert.equal(nanoToUsd(1), "0.000000001");
  assert.equal(nanoToUsd(1500000000), "1.500000000");
});
