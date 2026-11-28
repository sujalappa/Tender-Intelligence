import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import router from "../src/routes/tenders.js";
import { Tender } from "../src/models/Tender.js";
import { UsageEvent } from "../src/models/UsageEvent.js";

test("list and detail show the same per-tender total and isolate other tenders' costs", async (t) => {
  const run = { provider: "openai", model: "gpt-6.2-sol", pass: "extract", inputTokens: 100000, outputTokens: 10000 };
  const tenders = [{ _id: "one", title: "One", runs: [run], previousRuns: [run] }, { _id: "two", title: "Two", runs: [] }];
  const events = [{ tenderId: "one", kind: "chat", provider: "openai", model: "gpt-6.2-sol", inputTokens: 1000, outputTokens: 100 },
    { tenderId: "two", kind: "ocr", provider: "openai", model: "gpt-6.2-sol", costUsd: 9, costEstimated: true }];
  t.mock.method(Tender, "find", () => ({ sort: () => ({ lean: async () => tenders }) }));
  t.mock.method(Tender, "findById", (id) => ({ lean: async () => tenders.find((tender) => tender._id === id) }));
  t.mock.method(UsageEvent, "find", (query, projection) => {
    assert.equal(projection.model, 1);
    assert.equal(projection.costUsd, 1);
    return { lean: async () => typeof query.tenderId === "string" ? events.filter((e) => e.tenderId === query.tenderId) : events };
  });
  const app = express();
  app.use((req, _res, next) => { req.user = { role: "superadmin" }; next(); });
  app.use("/api/tenders", router);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/tenders`;
  const listResponse = await fetch(base);
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.ok(Math.abs(list[0].cost.usd - 0.603) < 1e-10);
  assert.equal(list[1].cost.usd, 9);
  assert.equal(list[0].runs, undefined);
  assert.equal(list[0].previousRuns, undefined);
  const detailResponse = await fetch(`${base}/one`);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json();
  assert.deepEqual(detail.cost, list[0].cost);
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.previousRuns, undefined);
  assert.equal(detail.usage.inputTokens, 201000);
  const missing = await fetch(`${base}/missing`);
  assert.equal(missing.status, 404);
});
