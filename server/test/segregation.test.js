import test from "node:test";
import assert from "node:assert/strict";
import { Completions } from "openai/resources/chat/completions/completions";
import { Tender } from "../src/models/Tender.js";
import { Clause } from "../src/models/Clause.js";
import { AskedQuestion } from "../src/models/AskedQuestion.js";
import { SummaryKey } from "../src/models/SummaryKey.js";
import { config } from "../src/config.js";
import { segregateTender, isJobActive } from "../src/services/segregation.js";
import { EXTRACTION_SCHEMA, CATEGORY_KEYS } from "../src/services/prompts.js";
import { PDFDocument } from "pdf-lib";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

function item(overrides = {}) {
  return { ...Object.fromEntries(Object.keys(EXTRACTION_SCHEMA.properties.items.items.properties).map((key) => [key, ""])),
    title: "Bid security", page: 1, pageEnd: 1, verbatim: "The bid security shall be INR 1000.", requirementDescription: "Submit bid security of INR 1000.",
    summary: "Bid security INR 1000", importance: "critical", flags: [], comparator: "n/a", clauseStatus: "EXPLICIT", ...overrides };
}

function fixture(t, respond) {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const tender = { _id: "tender", files: [{ name: "NIT.pdf", kind: "uploaded" }], pages: [{ file: "NIT.pdf", page: 1, text: "The bid security shall be INR 1000. A mandatory original certificate must be submitted." }], runs: [] };
  let clauses = [];
  let nextId = 1;
  const calls = [];
  const original = { defaultProvider: config.defaultProvider, openai: { ...config.openai }, verifyPass: config.verifyPass };
  config.defaultProvider = "openai";
  config.openai.apiKey = "test-only-placeholder";
  config.openai.model = "gpt-6.2-sol";
  config.openai.verifyModel = "gpt-6.2-astra";
  config.verifyPass = true;
  t.after(() => { config.defaultProvider = original.defaultProvider; Object.assign(config.openai, original.openai); config.verifyPass = original.verifyPass; });
  const matches = (c, q) => Object.entries(q).every(([key, value]) => {
    if (value && typeof value === "object" && "$ne" in value) return c[key] !== value.$ne;
    return c[key] === value;
  });
  t.mock.method(Tender, "findById", () => Object.assign(Promise.resolve(tender), { lean: async () => tender }));
  t.mock.method(Tender, "updateOne", async (_q, update) => {
    Object.assign(tender, update.$set || {});
    for (const [key, value] of Object.entries(update.$push || {})) (tender[key] ||= []).push(value);
  });
  t.mock.method(Clause, "find", (q) => ({ lean: async () => clauses.filter((c) => matches(c, q)).map((c) => ({ ...c })) }));
  t.mock.method(Clause, "deleteMany", async (q) => { clauses = clauses.filter((c) => !matches(c, q)); });
  const add = (c) => { const saved = { ...c, _id: `clause-${nextId++}` }; clauses.push(saved); return saved; };
  t.mock.method(Clause, "insertMany", async (items) => items.map(add));
  t.mock.method(Clause, "create", async (c) => add(c));
  t.mock.method(Clause, "updateOne", async (q, update) => Object.assign(clauses.find((c) => matches(c, q)), update.$set));
  t.mock.method(SummaryKey, "find", () => ({ lean: async () => [], sort: () => ({ lean: async () => [] }) }));
  t.mock.method(AskedQuestion, "find", () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }));
  t.mock.method(Completions.prototype, "create", async (body) => {
    calls.push(body);
    const json = await respond(body, { clauses, tender, calls });
    return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(json) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } };
  });
  return { tender, calls, clauses: () => clauses, addClause: add };
}

const isAudit = (body) => "missing" in body.response_format.json_schema.schema.properties;
const isOverview = (body) => "referenceNumber" in body.response_format.json_schema.schema.properties;
const overview = { referenceNumber: "NIT-1", citations: { emdAmount: 1 }, emdAmount: "INR 1000" };

test("Sol extracts, Astra adds/refines, then Sol builds an overview; resume avoids repeating completed calls", async (t) => {
  const f = fixture(t, (body, state) => {
    if (isAudit(body)) {
      assert.equal(body.model, "gpt-6.2-astra");
      assert.equal(body.reasoning_effort, "high");
      return { missing: [{ ...item({ title: "Original certificate", requirementDescription: "Submit the original certificate." }), category: "technical_qualification" }],
        corrections: [{ clauseId: state.clauses[0]._id, item: item({ amount: "INR 1000" }) }], notes: "Checked all pages" };
    }
    assert.equal(body.model, "gpt-6.2-sol");
    if (isOverview(body)) return overview;
    return { items: state.calls.length === 1 ? [item()] : [], notes: "" };
  });
  const summary = await segregateTender("tender", { resume: true });
  assert.equal(f.tender.status, "done");
  assert.equal(f.calls.length, 7);
  assert.equal(f.clauses().length, 2);
  assert.equal(f.clauses()[0].correctedByVerify, true);
  assert.equal(f.clauses()[0].amount, "INR 1000");
  assert.equal(summary.technical_qualification.fromVerify, 1);
  assert.equal(f.tender.overview.citations.emdAmount, "NIT.pdf#1");
  assert.equal(f.tender.runs.filter((r) => r.pass === "verify").length, 1);
  await segregateTender("tender", { resume: true });
  assert.equal(f.calls.length, 7);
  assert.equal(isJobActive("tender"), false);
});

test("failed extraction is recorded, marks tender failed, and releases the job guard", async (t) => {
  const f = fixture(t, () => { const err = new Error("Model access denied"); err.status = 403; throw err; });
  await assert.rejects(segregateTender("tender", { resume: true }), /Model access denied/);
  assert.equal(f.tender.status, "failed");
  assert.equal(f.calls.length, 1);
  assert.match(f.tender.runs[0].error, /Model access denied/);
  assert.equal(isJobActive("tender"), false);
});

test("bad audit citations fail visibly and resume reruns the audit while keeping extraction", async (t) => {
  let invalid = true;
  const f = fixture(t, (body) => {
    if (isAudit(body)) return { missing: invalid ? [{ ...item({ page: 999, pageEnd: 999 }), category: "legal" }] : [], corrections: [], notes: "" };
    if (isOverview(body)) return overview;
    return { items: [], notes: "" };
  });
  await assert.rejects(segregateTender("tender", { resume: true }), /unknown source page/);
  assert.equal(f.tender.status, "failed");
  assert.match(f.tender.runs.at(-1).error, /unknown source page/);
  invalid = false;
  await segregateTender("tender", { resume: true });
  assert.equal(f.tender.status, "done");
  assert.equal(f.calls.length, 8); // five extractions, failed audit, successful audit, overview
  assert.equal(f.clauses().length, 0);
});

test("verification can be disabled without changing the Sol extraction default", async (t) => {
  const f = fixture(t, (body) => isOverview(body) ? overview : { items: [], notes: "" });
  await segregateTender("tender", { resume: true, verify: false });
  assert.equal(f.calls.length, CATEGORY_KEYS.length + 1);
  assert.equal(f.calls.some(isAudit), false);
  assert.equal(f.tender.status, "done");
});

test("verification cannot overwrite a manual finding", async (t) => {
  const f = fixture(t, (body, state) => {
    if (isAudit(body)) return { missing: [], corrections: [{ clauseId: state.clauses[0]._id, item: item({ amount: "incorrect" }) }], notes: "" };
    return { items: [], notes: "" };
  });
  f.addClause({ ...item(), tenderId: "tender", source: "manual", category: "commercial", sourceFile: "NIT.pdf", amount: "INR 1000" });
  await assert.rejects(segregateTender("tender", { resume: true }), /manual finding/);
  assert.equal(f.clauses()[0].amount, "INR 1000");
  assert.equal(f.tender.status, "failed");
});

test("switching the extraction model on resume does not reuse another model's runs", async (t) => {
  const f = fixture(t, (body) => isOverview(body) ? overview : { items: [], notes: "" });
  f.tender.runs = CATEGORY_KEYS.map((category) => ({ category, pass: "extract", provider: "openrouter", model: "old-model", window: "p1-p1" }));
  await segregateTender("tender", { resume: true, provider: "openai", model: "gpt-6.2-sol", verify: false });
  assert.equal(f.calls.length, 6);
});

test("a fresh analysis retains previous run costs instead of resetting lifetime spend", async (t) => {
  const f = fixture(t, (body) => isOverview(body) ? overview : { items: [], notes: "" });
  const dir = await mkdtemp(path.join(tmpdir(), "tender-cost-history-"));
  const file = path.join(dir, "test.pdf");
  t.after(async () => { await unlink(file); await rmdir(dir); });
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Submit bid security of INR 1000 and the mandatory original certificate.");
  await writeFile(file, await pdf.save());
  f.tender.files[0].filePath = file;
  f.tender.previousRuns = [{ pass: "extract", costUsd: 0.5 }];
  f.tender.runs = [{ pass: "extract", costUsd: 1.5 }];
  await segregateTender("tender", { resume: false, followLinks: false, verify: false });
  assert.equal(f.tender.previousRuns.length, 2);
  assert.equal(f.tender.previousRuns.reduce((sum, r) => sum + r.costUsd, 0), 2);
  assert.equal(f.tender.runs.length, 6);
  assert.equal(f.tender.status, "done");
  assert.ok(f.tender.runs.every((r) => r.costUsd > 0));
});
