import test from "node:test";
import assert from "node:assert/strict";
import { openaiJson, strictSchema } from "../src/services/llm/openai.js";
import { config } from "../src/config.js";
import { contextWindowFor, defaultModelFor, taskModel, withRetry } from "../src/services/llm/index.js";
import * as prompts from "../src/services/prompts.js";

const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
const args = { model: "gpt-6.2-sol", system: "Extract", user: "Document", schema, maxTokens: 8000, reasoningEffort: "low" };
const response = (patch = {}) => ({ choices: [{ finish_reason: "stop", message: { content: '{"value":"correct"}' } }],
  usage: { prompt_tokens: 100, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 20 }, prompt_tokens_details: { cached_tokens: 50 } }, ...patch });
const client = (fn) => ({ chat: { completions: { create: fn } } });

test("direct OpenAI request uses strict JSON and native reasoning/output fields", async () => {
  const res = await openaiJson(args, client(async (body, options) => {
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.reasoning_effort, "low");
    assert.equal(body.max_completion_tokens, 8000);
    assert.equal(body.response_format.json_schema.strict, true);
    assert.equal(body.response_format.json_schema.schema.additionalProperties, false);
    assert.equal(body.store, false);
    assert.equal(body.temperature, undefined);
    assert.equal(body.provider, undefined);
    assert.equal(body.reasoning, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    return response();
  }));
  assert.deepEqual(res.json, { value: "correct" });
  assert.equal(res.usage.inputTokens, 100);
  assert.equal(res.usage.outputTokens, 30);
  assert.equal(res.usage.reasoningTokens, 20);
  assert.equal(res.usage.cachedInputTokens, 50);
  assert.ok(Math.abs(res.usage.costUsd - 0.000405) < 1e-12);
  assert.equal(res.usage.costEstimated, true);
});

test("all public output schemas can be closed recursively without changing originals", () => {
  const check = (s) => {
    if (s.type === "object") {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual(s.required, Object.keys(s.properties));
      Object.values(s.properties).forEach(check);
    }
    if (s.items) check(s.items);
  };
  for (const [name, original] of Object.entries(prompts).filter(([name]) => name.endsWith("_SCHEMA"))) {
    const before = JSON.stringify(original);
    check(strictSchema(original));
    assert.equal(JSON.stringify(original), before, name);
  }
});

test("truncation, refusals and malformed output fail once and retain billed usage", async () => {
  for (const choice of [
    { finish_reason: "length", message: { content: "{" } },
    { finish_reason: "stop", message: { refusal: "Cannot comply" } },
    { finish_reason: "content_filter", message: {} },
    { finish_reason: "stop", message: { content: "invalid" } },
  ]) {
    let calls = 0;
    await assert.rejects(withRetry(() => openaiJson(args, client(async () => { calls++; return response({ choices: [choice] }); })), { baseMs: 1 }), (err) => {
      assert.equal(err.retryable, false);
      assert.equal(err.usage.outputTokens, 30);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("PDF transcription sends the one-page file to direct OpenAI", async () => {
  const file = [{ type: "file", file: { filename: "page-7.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } }];
  await openaiJson({ ...args, user: file }, client(async (body) => {
    assert.deepEqual(body.messages[1].content, file);
    return response();
  }));
});

test("GPT windows use the real context and tasks follow configured defaults", () => {
  assert.equal(contextWindowFor("gpt-6.2-sol"), 1_050_000);
  assert.equal(contextWindowFor("gpt-6.2-astra"), 1_050_000);
  assert.equal(contextWindowFor("openai/gpt-6.2-astra"), 1_050_000);
  assert.equal(contextWindowFor("unknown"), 128_000);
  const original = config.defaultProvider;
  config.defaultProvider = "openai";
  try {
    assert.deepEqual(taskModel(), { provider: "openai", model: config.openai.model });
    assert.equal(defaultModelFor("openai"), config.openai.model);
    assert.equal(taskModel({ provider: "gemini" }).model, config.gemini.model);
  } finally { config.defaultProvider = original; }
});
