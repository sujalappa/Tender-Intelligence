// USD per million tokens, OpenAI Standard pricing checked 2026-11-28.
// https://developers.openai.com/api/docs/models/gpt-6.2-sol
// https://developers.openai.com/api/docs/models/gpt-6.2-astra
const OPENAI_RATES = {
  "gpt-6.2-sol": { input: 2, cached: 0.1, output: 10 },
  "gpt-6.2-astra": { input: 8, cached: 0.4, output: 40 },
};
const amount = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** Price each call separately: long-context rates must not use a tender's combined tokens. */
export function priceCall(call, openrouterRates = {}) {
  if (amount(call.costUsd)) return { costUsd: call.costUsd, costEstimated: call.costEstimated !== false, costSource: call.costSource || "Stored cost" };
  const input = call.inputTokens || 0;
  const output = call.outputTokens || 0; // already includes reasoning; never add it twice
  if (!amount(input) || !amount(output) || input + output === 0) return {};
  const cached = Math.min(input, Math.max(0, call.cachedInputTokens || 0));
  if (call.provider === "openai") {
    const rates = OPENAI_RATES[call.model];
    if (!rates) return {};
    const long = input > 272000;
    return {
      costUsd: ((input - cached) * rates.input * (long ? 2 : 1) + cached * rates.cached * (long ? 2 : 1) + output * rates.output * (long ? 1.5 : 1)) / 1e6,
      costEstimated: true,
      costSource: "OpenAI Standard token rates (2026-11-28)",
    };
  }
  const rates = call.provider === "openrouter" ? openrouterRates[call.model] : null;
  if (!rates || !amount(rates.input) || !amount(rates.output)) return {};
  return {
    costUsd: ((input - cached) * rates.input + cached * (rates.cached ?? rates.input) + output * rates.output) / 1e6,
    costEstimated: true,
    costSource: "Current OpenRouter catalog token rates",
  };
}

/** Keep per-call estimates when combining a chat fallback or summary-key calls. */
export function combineUsage(a, b) {
  const out = {};
  for (const key of ["inputTokens", "outputTokens", "reasoningTokens", "cachedInputTokens"]) out[key] = (a[key] || 0) + (b[key] || 0);
  if (amount(a.costUsd) && amount(b.costUsd)) Object.assign(out, {
    costUsd: a.costUsd + b.costUsd,
    costEstimated: a.costEstimated !== false || b.costEstimated !== false,
    costSource: a.costSource === b.costSource ? a.costSource : "Combined per-call costs",
  });
  return out;
}

function costTotal(calls, rates) {
  let usd = 0, pricedCalls = 0, unpricedCalls = 0, estimated = false;
  for (const call of calls) {
    const price = priceCall(call, rates);
    if (amount(price.costUsd)) { usd += price.costUsd; pricedCalls++; estimated ||= price.costEstimated; }
    else unpricedCalls++;
  }
  return { usd: pricedCalls ? usd : null, currency: "USD", estimated, complete: unpricedCalls === 0, pricedCalls, unpricedCalls };
}

/** Shared by list and detail endpoints; historical runs never appear twice. */
export function tenderCost(tender, events = [], rates = {}) {
  const analysis = tender.runs || [];
  const previous = tender.previousRuns || [];
  const all = [...analysis, ...previous, ...events];
  const groups = {};
  for (const run of analysis) (groups[run.pass || "extract"] ||= []).push(run);
  if (previous.length) groups["previous-analysis"] = previous;
  for (const event of events) (groups[event.kind] ||= []).push(event);
  return {
    ...costTotal(all, rates),
    analysis: costTotal(analysis, rates),
    byKind: Object.fromEntries(Object.entries(groups).map(([kind, calls]) => [kind, costTotal(calls, rates)])),
  };
}

let cachedRates = {}, expiresAt = 0, inFlight;
/** Older gateway runs have token counts but no reported charge. Cache public estimates. */
export async function loadCostRates(tenders, events = []) {
  const calls = [...tenders.flatMap((t) => [...(t.runs || []), ...(t.previousRuns || [])]), ...events];
  if (!calls.some((c) => c.provider === "openrouter" && !amount(c.costUsd))) return {};
  if (Date.now() < expiresAt) return cachedRates;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error("Pricing unavailable");
      const { data } = await res.json();
      cachedRates = Object.fromEntries(data.flatMap((m) => {
        const input = Number(m.pricing?.prompt), output = Number(m.pricing?.completion);
        if (m.pricing?.prompt == null || m.pricing?.completion == null || !amount(input) || !amount(output)) return [];
        return [[m.id, { input: input * 1e6, output: output * 1e6,
          ...(m.pricing.input_cache_read != null && amount(Number(m.pricing.input_cache_read)) ? { cached: Number(m.pricing.input_cache_read) * 1e6 } : {}) }]];
      }));
      expiresAt = Date.now() + 10 * 60 * 1000;
    } catch { expiresAt = Date.now() + 60000; }
    finally { inFlight = null; }
    return cachedRates;
  })();
  return inFlight;
}
