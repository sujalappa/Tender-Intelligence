import test from "node:test";
import assert from "node:assert/strict";
import { priceCall, combineUsage, tenderCost, loadCostRates } from "../src/services/cost.js";
import { openrouterJson } from "../src/services/llm/openrouter.js";
import { config } from "../src/config.js";
import { Completions } from "openai/resources/chat/completions/completions";

const sol = { provider: "openai", model: "gpt-6.2-sol" };
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);

test("Sol and Astra apply cached rates and include reasoning once", () => {
  close(priceCall({ ...sol, inputTokens: 100000, cachedInputTokens: 50000, outputTokens: 20000, reasoningTokens: 10000 }).costUsd, 0.305);
  close(priceCall({ ...sol, model: "gpt-6.2-astra", inputTokens: 100000, outputTokens: 20000 }).costUsd, 1.6);
});

test("long-context premium applies to each complete call above 272k", () => {
  close(priceCall({ ...sol, inputTokens: 272000, outputTokens: 10000 }).costUsd, 0.644);
  close(priceCall({ ...sol, inputTokens: 300000, cachedInputTokens: 100000, outputTokens: 10000 }).costUsd, 0.97);
});

test("two short calls stay short when chat fallback combines usage", () => {
  const call = { inputTokens: 200000, outputTokens: 10000 };
  const priced = { ...call, ...priceCall({ ...sol, ...call }) };
  const combined = combineUsage(priced, priced);
  close(combined.costUsd, 1);
  close(priceCall({ ...sol, ...combined }).costUsd, 1);
  assert.equal(combined.inputTokens, 400000);
  const tender = tenderCost({}, [{ ...sol, kind: "chat-fulldoc", ...combined }]);
  close(tender.usd, 1);
});

test("stored and provider-reported charges remain stable, including zero", () => {
  close(priceCall({ ...sol, inputTokens: 1000000, outputTokens: 100000, costUsd: 0.12, costEstimated: false }).costUsd, 0.12);
  const zero = priceCall({ provider: "openrouter", costUsd: 0, costEstimated: false });
  assert.equal(zero.costUsd, 0);
  assert.equal(zero.costEstimated, false);
});

test("unknown pricing and absent usage are unavailable instead of zero", () => {
  assert.deepEqual(priceCall({ provider: "gemini", model: "unknown", inputTokens: 100 }), {});
  assert.deepEqual(priceCall({ ...sol }), {});
  const cost = tenderCost({ runs: [{ provider: "unknown", inputTokens: 100 }] });
  assert.equal(cost.usd, null);
  assert.equal(cost.complete, false);
  assert.equal(cost.unpricedCalls, 1);
  const fresh = tenderCost({});
  assert.equal(fresh.usd, null);
  assert.equal(fresh.unpricedCalls, 0);
});

test("totals include current, archived analysis and later activity without double counting", () => {
  const run = { ...sol, pass: "extract", inputTokens: 100000, outputTokens: 10000 };
  const cost = tenderCost({ runs: [run, { ...run, pass: "verify", model: "gpt-6.2-astra" }], previousRuns: [run] },
    [{ ...run, kind: "chat" }, { provider: "unpriced", kind: "ocr", inputTokens: 50 }]);
  close(cost.usd, 2.1);
  close(cost.analysis.usd, 1.5);
  close(cost.byKind["previous-analysis"].usd, 0.3);
  close(cost.byKind.chat.usd, 0.3);
  assert.equal(cost.complete, false);
  assert.equal(cost.pricedCalls, 4);
  assert.equal(cost.unpricedCalls, 1);
});

test("legacy OpenRouter estimates use supplied catalog rates and avoid network for OpenAI", async () => {
  close(priceCall({ provider: "openrouter", model: "example", inputTokens: 1000000, outputTokens: 100000, cachedInputTokens: 500000 },
    { example: { input: 1, cached: 0.1, output: 2 } }).costUsd, 0.75);
  assert.deepEqual(await loadCostRates([{ runs: [{ ...sol, inputTokens: 100 }] }]), {});
});

test("OpenRouter adapter retains provider-reported cost", async (t) => {
  const key = config.openrouter.apiKey;
  config.openrouter.apiKey = "test-only-placeholder";
  t.after(() => { config.openrouter.apiKey = key; });
  t.mock.method(Completions.prototype, "create", async (body) => {
    assert.deepEqual(body.usage, { include: true });
    return { choices: [{ finish_reason: "stop", message: { content: '{"value":"ok"}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0123 } };
  });
  const out = await openrouterJson({ model: "example", system: "test", user: "test", schema: { type: "object" } });
  close(out.usage.costUsd, 0.0123);
  assert.equal(out.usage.costEstimated, false);
});
