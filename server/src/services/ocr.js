import fs from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import { config } from "../config.js";
import { openaiJson } from "./llm/openai.js";
import { recordUsage } from "../models/UsageEvent.js";

/**
 * OCR for scanned pages only. pdfjs reads a PDF's text layer; a scanned page
 * has none, so it reaches the model as "[NO EXTRACTABLE TEXT]" and whatever
 * it says (often the whole technical spec) is simply missing from the
 * analysis. Pages that DO have text never come here — that text is exact,
 * free, and better than any OCR.
 *
 * Uses direct OpenAI Sol by default, with the OpenRouter/Mistral parser as
 * an explicit alternative. Each scanned page is sent as a one-page PDF,
 * keeping attribution unambiguous and avoiding resending text-layer pages.
 */

/** A page with less text than this is treated as scanned. */
export const SCANNED_MAX_CHARS = 30;
export const isScanned = (p) => (p.text || "").trim().length < SCANNED_MAX_CHARS;

const CONCURRENCY = 4;

/**
 * Fill in `text` for the scanned pages of one parsed file, in place.
 * @param {string} filePath
 * @param {{page:number,text:string,ocr?:boolean}[]} pages
 * @param {{ budget: {left:number}, onLog?: (msg:string)=>void }} opts
 *   `budget.left` is shared across files so one tender can't exceed the cap.
 * @returns {Promise<{attempted:number, recovered:number, failed:number, skipped:number}>}
 */
export async function ocrScannedPages(filePath, pages, { budget, onLog = () => {}, tenderId }) {
  const todo = pages.filter(isScanned);
  const stats = { attempted: 0, recovered: 0, failed: 0, skipped: 0 };
  if (!todo.length) return stats;

  const allowed = todo.slice(0, Math.max(0, budget.left));
  stats.skipped = todo.length - allowed.length;
  budget.left -= allowed.length;
  if (!allowed.length) return stats;

  let src;
  try {
    src = await PDFDocument.load(await fs.readFile(filePath), { ignoreEncryption: true });
  } catch (e) {
    onLog(`could not open for OCR: ${e.message}`);
    stats.failed = allowed.length;
    return stats;
  }

  let next = 0;
  const worker = async () => {
    while (next < allowed.length) {
      const p = allowed[next++];
      stats.attempted++;
      try {
        const one = await PDFDocument.create();
        const [copied] = await one.copyPages(src, [p.page - 1]);
        one.addPage(copied);
        const text = await ocrOnePagePdf(Buffer.from(await one.save()), `page-${p.page}.pdf`, tenderId);
        if (text.trim().length >= SCANNED_MAX_CHARS) {
          p.text = text.trim();
          p.ocr = true;
          stats.recovered++;
        } else {
          stats.failed++; // genuinely blank page, or OCR found nothing
        }
      } catch (e) {
        stats.failed++;
        onLog(`OCR failed on p.${p.page}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, allowed.length) }, worker));
  return stats;
}

/**
 * Send one page to the configured provider. On the OpenRouter path the
 * parser's own output (message.annotations) is preferred —
 * it is Mistral's text verbatim. The model is also asked to copy the page out
 * word for word, which is only used if no annotation comes back.
 */
async function ocrOnePagePdf(buf, filename, tenderId) {
  if (config.ocr.provider === "openai") {
    const t0 = Date.now();
    const res = await openaiJson({
      model: config.ocr.openaiModel,
      reasoningEffort: "low",
      maxTokens: 12000,
      system: "Transcribe this single scanned tender page exactly. Preserve every word, number, table cell, stamp and footnote in reading order. Separate table cells with |. Write [illegible] for unreadable characters; never guess or repair a number. Return only JSON with the page text in 'text'.",
      user: [{ type: "file", file: { filename, file_data: `data:application/pdf;base64,${buf.toString("base64")}` } }],
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    });
    if (tenderId) await recordUsage({ tenderId, kind: "ocr", provider: "openai", model: config.ocr.openaiModel, ...res.usage, durationMs: Date.now() - t0 });
    return res.json.text || "";
  }
  if (config.ocr.provider !== "openrouter") throw new Error(`Unknown OCR provider: ${config.ocr.provider}`);
  if (!config.openrouter.apiKey) throw new Error("OPENROUTER_API_KEY is not set");
  const t0 = Date.now();
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.openrouter.apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": config.openrouter.siteUrl,
      "X-Title": config.openrouter.appName,
    },
    body: JSON.stringify({
      model: config.ocr.model,
      temperature: 0,
      max_tokens: 6000,
      usage: { include: true },
      plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Copy out the full text of the attached page exactly as written — every word, number, table cell and stamp, in reading order. Render tables as plain rows with cells separated by \" | \". No commentary, no summary, nothing added.",
            },
            { type: "file", file: { filename, file_data: `data:application/pdf;base64,${buf.toString("base64")}` } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(3 * 60 * 1000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${j?.error?.message || "no detail"}`);
  if (tenderId) await recordUsage({
    tenderId, kind: "ocr", provider: "openrouter", model: config.ocr.model,
    inputTokens: j.usage?.prompt_tokens || 0, outputTokens: j.usage?.completion_tokens || 0,
    ...(typeof j.usage?.cost === "number" && j.usage.cost >= 0 ? {
      costUsd: j.usage.cost, costEstimated: false, costSource: "OpenRouter reported OCR charge",
    } : {}),
    durationMs: Date.now() - t0,
  });

  const msg = j.choices?.[0]?.message || {};
  const fromParser = (msg.annotations || [])
    .filter((a) => a?.type === "file")
    .flatMap((a) => a.file?.content || [])
    .filter((c) => c?.type === "text" && c.text)
    .map((c) => c.text)
    .join("\n");
  return fromParser.trim() ? fromParser : typeof msg.content === "string" ? msg.content : "";
}
