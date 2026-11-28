import OpenAI from "openai";
import { config } from "../../config.js";
import { priceCall } from "../cost.js";

let client;
function getClient() {
  if (!config.openai.apiKey) throw new Error("OPENAI_API_KEY is not set");
  // The shared retry wrapper owns retries so attempts remain visible.
  client ??= new OpenAI({ baseURL: "https://api.openai.com/v1", apiKey: config.openai.apiKey, maxRetries: 0, timeout: config.llmTimeoutMs });
  return client;
}

/** Close every object for OpenAI's strict schema subset, without mutating shared schemas. */
export function strictSchema(schema) {
  const out = { ...schema };
  if (out.type === "object") {
    if (out.additionalProperties && typeof out.additionalProperties === "object") {
      throw new Error("OpenAI strict schemas require named properties instead of open dictionaries");
    }
    out.properties = Object.fromEntries(Object.entries(out.properties || {}).map(([key, value]) => [key, strictSchema(value)]));
    out.additionalProperties = false;
    out.required = Object.keys(out.properties);
  }
  if (out.items) out.items = strictSchema(out.items);
  for (const key of ["anyOf", "oneOf", "allOf"]) if (out[key]) out[key] = out[key].map(strictSchema);
  return out;
}

// Injectable client keeps request/response handling testable without spending credits.
export async function openaiJson({ model, system, user, schema, maxTokens, reasoningEffort = config.openai.reasoningEffort }, ai = getClient()) {
  const res = await ai.chat.completions.create({
    model: model || config.openai.model,
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    reasoning_effort: reasoningEffort,
    max_completion_tokens: maxTokens || config.openai.maxTokens,
    response_format: { type: "json_schema", json_schema: { name: "tender_result", strict: true, schema: strictSchema(schema) } },
    store: false,
  }, { signal: AbortSignal.timeout(config.llmTimeoutMs) });
  const usage = {
    inputTokens: res.usage?.prompt_tokens || 0,
    outputTokens: res.usage?.completion_tokens || 0,
    reasoningTokens: res.usage?.completion_tokens_details?.reasoning_tokens || 0,
    cachedInputTokens: res.usage?.prompt_tokens_details?.cached_tokens || 0,
  };
  Object.assign(usage, priceCall({ provider: "openai", model: model || config.openai.model, ...usage }));
  const choice = res.choices?.[0];
  const fail = (message) => {
    const err = new Error(message);
    err.usage = usage;
    err.retryable = false;
    throw err;
  };
  if (choice?.finish_reason === "length") fail("OpenAI output limit reached before the result finished. Raise the output token limit or lower reasoning effort.");
  if (choice?.message?.refusal) fail(`OpenAI refused the request: ${choice.message.refusal}`);
  if (choice?.finish_reason !== "stop") fail(`OpenAI returned an incomplete response (${choice?.finish_reason || "no choice"})`);
  const raw = choice.message.content || "";
  let json;
  try { json = JSON.parse(raw); } catch { fail("OpenAI returned invalid JSON"); }
  return { json, raw, usage };
}
