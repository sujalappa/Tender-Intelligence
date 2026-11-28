import test from "node:test";
import assert from "node:assert/strict";
import { Completions } from "openai/resources/chat/completions/completions";
import { Tender } from "../src/models/Tender.js";
import { Clause } from "../src/models/Clause.js";
import { SummaryKey } from "../src/models/SummaryKey.js";
import { UsageEvent } from "../src/models/UsageEvent.js";
import { answerChat } from "../src/services/chat.js";
import { generateExecutiveSummary } from "../src/services/execSummary.js";
import { interpretClause } from "../src/services/interpret.js";
import { ocrScannedPages } from "../src/services/ocr.js";
import { config } from "../src/config.js";
import { PDFDocument } from "pdf-lib";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

function fixture(t, respond) {
  const previous = { defaultProvider: config.defaultProvider, openai: { ...config.openai }, typesafe: { ...config.typesafe }, ocr: { ...config.ocr } };
  config.defaultProvider = "openai";
  Object.assign(config.openai, { apiKey: "test-only-placeholder", model: "gpt-6.2-sol", interpretModel: "gpt-6.2-astra" });
  config.typesafe.enabled = false;
  Object.assign(config.ocr, { provider: "openai", openaiModel: "gpt-6.2-sol" });
  t.after(() => {
    config.defaultProvider = previous.defaultProvider;
    for (const key of ["openai", "typesafe", "ocr"]) Object.assign(config[key], previous[key]);
  });
  const tender = { _id: "tender", title: "Old tender", provider: "openrouter", model: "deepseek/old-model",
    files: [{ name: "NIT.pdf", pageCount: 1 }], pages: [{ file: "NIT.pdf", page: 1, text: "Submit bid security of INR 1000." }] };
  const clause = { _id: "clause", title: "Bid security", category: "commercial", sourceFile: "NIT.pdf", page: 1, amount: "INR 1000", importance: "critical", verbatim: "Submit bid security of INR 1000." };
  const usage = [];
  t.mock.method(Tender, "findById", () => ({ lean: async () => tender }));
  t.mock.method(Tender, "updateOne", async () => ({}));
  t.mock.method(Clause, "find", () => ({ lean: async () => [clause] }));
  t.mock.method(Clause, "findOne", () => ({ lean: async () => clause }));
  t.mock.method(Clause, "updateOne", async () => ({}));
  t.mock.method(SummaryKey, "find", () => ({ sort: () => ({ lean: async () => [] }) }));
  t.mock.method(UsageEvent, "create", async (doc) => { usage.push(doc); return doc; });
  t.mock.method(Completions.prototype, "create", async function (body) {
    assert.equal(this._client.baseURL, "https://api.openai.com/v1");
    return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify(respond(body)) } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 10 } } };
  });
  return { usage };
}

test("chat on an older OpenRouter tender uses Sol without re-extraction", async (t) => {
  fixture(t, (body) => {
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.reasoning_effort, "low");
    return { reply: "INR 1000 [NIT.pdf p1]", topic: "", category: "commercial", answeredFromClauses: true };
  });
  const out = await answerChat("tender", { message: "What is the EMD?" });
  assert.match(out.reply, /INR 1000/);
  assert.equal(out.searchedFullDocument, false);
});

test("executive summaries on older tenders use Sol and retain citation validation", async (t) => {
  const f = fixture(t, (body) => {
    assert.equal(body.model, "gpt-6.2-sol");
    return { headline: "Tender", atAGlance: [{ label: "EMD", value: "INR 1000", file: "NIT.pdf", page: 1 },
      { label: "Bad citation", value: "Invalid", file: "NIT.pdf", page: 999 }], sections: [], watchouts: [] };
  });
  const out = await generateExecutiveSummary("tender");
  assert.equal(out.model, "gpt-6.2-sol");
  assert.equal(out.atAGlance[0].page, 1);
  assert.equal(out.atAGlance[1].page, 0);
  assert.equal(f.usage[0].reasoningTokens, 10);
});

test("interpretation uses Astra high and makes no optional scoring call by default", async (t) => {
  const f = fixture(t, (body) => {
    assert.equal(body.model, "gpt-6.2-astra");
    assert.equal(body.reasoning_effort, "high");
    return { readings: [{ title: "Bid security", meaning: "Pay INR 1000", basis: "INR 1000", ifWrong: "" }], whyAmbiguous: "", preBidQuery: "" };
  });
  const out = await interpretClause("tender", "clause");
  assert.equal(out.readingsModel, "gpt-6.2-astra");
  assert.equal(out.scoring.status, "unavailable");
  assert.equal(f.usage.length, 1);
});

test("scanned-page OCR sends only the affected page to Sol and records usage", async (t) => {
  const f = fixture(t, (body) => {
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.messages[1].content[0].type, "file");
    assert.match(body.messages[1].content[0].file.file_data, /^data:application\/pdf;base64,/);
    return { text: "Submit the mandatory original certificate before the bid deadline." };
  });
  const dir = await mkdtemp(path.join(tmpdir(), "tender-ocr-test-"));
  const file = path.join(dir, "test.pdf");
  t.after(async () => { await unlink(file); await rmdir(dir); });
  const pdf = await PDFDocument.create();
  pdf.addPage(); pdf.addPage();
  await writeFile(file, await pdf.save());
  const pages = [{ page: 1, text: "This existing text layer is sufficiently long and must not be sent for OCR." }, { page: 2, text: "" }];
  const result = await ocrScannedPages(file, pages, { budget: { left: 1 }, tenderId: "tender" });
  assert.equal(result.attempted, 1);
  assert.equal(result.recovered, 1);
  assert.equal(pages[0].ocr, undefined);
  assert.equal(pages[1].ocr, true);
  assert.equal(f.usage[0].kind, "ocr");
});
