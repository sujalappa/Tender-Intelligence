import path from "node:path";
import crypto from "node:crypto";
import { config } from "../config.js";
import { Tender } from "../models/Tender.js";
import { Clause } from "../models/Clause.js";
import { extractDocument, isWordFile, estimateTokens, renderPages, windowPages, mergeFiles, rehydratePages } from "./pdf.js";
import { fetchLinkedFiles } from "./linkedDocs.js";
import { ocrScannedPages, isScanned } from "./ocr.js";
import { AskedQuestion } from "../models/AskedQuestion.js";
import { SummaryKey } from "../models/SummaryKey.js";
import { completeJson, contextWindowFor, defaultModelFor, withRetry } from "./llm/index.js";
import {
  CATEGORY_KEYS,
  EXTRACTION_SCHEMA,
  OVERVIEW_SCHEMA,
  AUDIT_SCHEMA,
  auditPrompt,
  extractionPrompt,
  overviewPrompt,
} from "./prompts.js";

// Reserve room for the prompt scaffolding + the model's output.
const OUTPUT_RESERVE = 80_000;

/**
 * Tracks which tenders have a segregation job genuinely alive in THIS
 * process right now. This is the only reliable source of truth for "is a
 * run actually still running" — a DB status of "segregating" that hasn't
 * updated in a while is ambiguous (a single LLM call can legitimately take
 * 15+ minutes) and cannot be told apart from an abandoned job (server
 * restarted mid-run, the old promise just vanished) by elapsed time alone.
 * Letting a second job start while the first is genuinely still running
 * causes duplicate API spend AND data corruption (one job's cleanup wipes
 * the other's saved clauses) — isJobActive() is the guard against that.
 */
const activeJobs = new Map();
export function isJobActive(tenderId) {
  return activeJobs.has(String(tenderId));
}

/**
 * Full segregation job for one tender:
 *   parse all uploaded PDFs -> auto-fetch linked PDFs found inside them ->
 *   merge into one page corpus -> for each category: extract (per window)
 *   -> save -> independent Astra audit (OpenAI runs) -> overview pass.
 *
 * `resume: true` skips re-parsing (reuses already-stored pages/files) and
 * skips any category that already has a fully successful extract run
 * recorded — so recovering an abandoned job doesn't re-spend
 * the tokens/time already paid for. `resume: false` (default) always does a
 * full fresh run, which is what you want after deliberately changing model/
 * provider/categories.
 */
export async function segregateTender(tenderId, { provider, model, followLinks = config.followLinks, categories, resume = false, verify = config.verifyPass } = {}) {
  const key = String(tenderId);
  if (activeJobs.has(key)) throw new Error("Segregation is already running for this tender");
  activeJobs.set(key, { startedAt: Date.now() });

  // When the caller names categories explicitly on a resume, they mean "run
  // THESE" — including ones that already have a successful run (e.g. to
  // redo a category whose extraction turned out to be bad). Without an
  // explicit list, resume skips whatever already succeeded.
  const forced = resume && Array.isArray(categories) && categories.length > 0;
  categories = Array.isArray(categories) && categories.length ? categories : CATEGORY_KEYS;

  try {
    const tender = await Tender.findById(tenderId);
    if (!tender) throw new Error("Tender not found");
    provider ||= resume ? tender.provider || config.defaultProvider : config.defaultProvider;
    model ||= (resume && provider === tender.provider ? tender.model : null) || defaultModelFor(provider);
    const priorRuns = resume ? (tender.runs || []).map((r) => ({ category: r.category, pass: r.pass, error: r.error, provider: r.provider, model: r.model, window: r.window })) : [];

    const log = async (progress, patch = {}) => {
      console.log(`[segregate ${tenderId}] ${progress}`);
      await Tender.updateOne({ _id: tenderId }, { $set: { progress, ...patch } });
    };
    // Audit trail of attempts — separate from `runs`, which only records
    // attempts that actually came back.
    const note = async (msg) => {
      const line = `${new Date().toISOString()} ${msg}`;
      console.log(`[segregate ${tenderId}] [event] ${msg}`);
      await Tender.updateOne({ _id: tenderId }, { $push: { events: line } });
    };
    const linkLog = resume ? [...(tender.linkLog || [])] : [];
    const logLink = (msg) => { console.log(`[segregate ${tenderId}] [links] ${msg}`); linkLog.push(msg); };

    try {
      // ---- 1. Parse (or reuse, when resuming) --------------------------------
      const initialPatch = { status: "parsing", provider, model, error: "" };
      if (!resume) Object.assign(initialPatch, { runs: [], linkLog: [], events: [] });
      await log(resume ? "Resuming…" : "Parsing PDF(s)", initialPatch);

      // If the previous process died mid-call, the tender is still frozen on a
      // "calling …" progress line with no matching run. Say so explicitly —
      // that attempt was billed by the provider but its result never arrived.
      if (resume && /calling/.test(tender.progress || "")) {
        const m = tender.progress.match(/^(\w+): (extract|verify)/);
        await note(`previous attempt lost — server restarted while waiting on "${m ? `${m[1]} ${m[2]}` : tender.progress}" (billed by provider, result never received)`);
      }
      if (forced) await note(`resume with forced categories: ${categories.join(", ")} (will redo even if already done)`);

      let taggedPages, pageIndex, toGlobal, totalPages;
      const canReuseParse = resume && tender.pages?.length && tender.files?.length;

      if (canReuseParse) {
        await log("Reusing already-parsed pages and files — skipping re-parse and re-link-fetch");
        ({ taggedPages, pageIndex, toGlobal, totalPages } = rehydratePages(
          tender.pages.map((p) => ({ file: p.file, page: p.page, text: p.text, links: p.links || [], ocr: p.ocr }))
        ));
      } else {
        const uploaded = tender.files.filter((f) => f.kind === "uploaded");
        const parsedUploaded = [];
        for (const f of uploaded) {
          const { pageCount, pages, approxPages } = await extractDocument(f.filePath);
          parsedUploaded.push({ name: f.name, filePath: f.filePath, kind: "uploaded", pageCount, pages, approxPages });
        }

        // ---- Follow links found inside the uploaded PDFs -------------------
        let parsedLinked = [];
        if (followLinks) {
          await log("Checking links inside the PDF(s) for attached documents…");
          const destDir = uploaded[0]?.filePath ? path.dirname(uploaded[0].filePath) : "uploads";
          const { linked, candidateCount } = await fetchLinkedFiles(parsedUploaded, destDir, {
            maxLinked: config.maxLinkedDocs,
            maxAttempts: config.maxLinkedDocs * 2,
            onLog: logLink,
          });
          parsedLinked = linked;
          if (candidateCount === 0) logLink("no links found in the uploaded PDF(s)");
          else if (linked.length === 0) logLink(`found ${candidateCount} link(s), none were fetchable PDFs`);
        }

        // ---- OCR scanned pages (no text layer) --------------------------------
        if (config.ocr.enabled) {
          const scannedTotal = [...parsedUploaded, ...parsedLinked].filter((f) => !isWordFile(f.filePath)).reduce((n, f) => n + f.pages.filter(isScanned).length, 0);
          if (scannedTotal > 0) {
            await log(`Reading ${scannedTotal} scanned page(s) with OCR…`);
            const budget = { left: config.ocr.maxPages };
            for (const f of [...parsedUploaded, ...parsedLinked]) {
              if (isWordFile(f.filePath)) continue; // OCR reads PDFs; a Word file's text is already exact
              const r = await ocrScannedPages(f.filePath, f.pages, { budget, tenderId, onLog: (m) => note(`${f.name}: ${m}`) });
              if (r.attempted || r.skipped) {
                await note(`OCR "${f.name}": ${r.recovered} page(s) read, ${r.failed} blank/failed${r.skipped ? `, ${r.skipped} not attempted (OCR_MAX_PAGES=${config.ocr.maxPages} reached)` : ""}`);
              }
            }
          }
        }

        // Drop exact duplicates before merging. The same document uploaded
        // under two names (seen: two 150-page files with identical text) sent
        // every one of its pages to the model twice on every call — ~88k
        // wasted tokens per call on that tender — and all clauses got cited
        // to the first copy anyway. Compared on extracted text, not bytes, so
        // a re-saved copy of the same document is still caught. Files with no
        // text at all (scanned) are never treated as duplicates of each other.
        const seen = new Map();
        const skippedFiles = [];
        const allParsed = [];
        for (const f of [...parsedUploaded, ...parsedLinked]) {
          const text = f.pages.map((p) => p.text).join(" ");
          if (text.trim().length > 0) {
            const hash = crypto.createHash("sha1").update(text).digest("hex");
            if (seen.has(hash)) {
              skippedFiles.push({ name: f.name, duplicateOf: seen.get(hash) });
              await note(`skipped "${f.name}" — identical content to "${seen.get(hash)}", not sent to the model twice`);
              continue;
            }
            seen.set(hash, f.name);
          }
          allParsed.push(f);
        }
        ({ taggedPages, pageIndex, toGlobal, totalPages } = mergeFiles(allParsed));

        const fullText = taggedPages.map((p) => p.text).join("\n");
        await Tender.updateOne(
          { _id: tenderId },
          {
            $set: {
              files: allParsed.map((f) => ({
                name: f.name,
                filePath: f.filePath,
                kind: f.kind,
                pageCount: f.pageCount,
                approxPages: f.approxPages || undefined,
                sourceUrl: f.sourceUrl,
                fetchedFrom: f.fetchedFrom,
              })),
              pages: taggedPages.map((p) => ({ file: p.file, page: p.page, text: p.text, links: p.links, ocr: p.ocr || undefined })),
              skippedFiles,
              pageCount: totalPages,
              charCount: fullText.length,
              linkLog,
            },
          }
        );

        const scanned = taggedPages.filter((p) => p.text.length < 20).length;
        if (scanned > 0) console.warn(`[segregate ${tenderId}] ${scanned}/${totalPages} pages have no text (scanned?)`);
      }

      const toLocal = (globalPage) => pageIndex[globalPage];
      const estTokens = estimateTokens(renderPages(taggedPages));
      await Tender.updateOne({ _id: tenderId }, { $set: { estTokens } });

      // ---- 2. Window ------------------------------------------------------
      const budget = Math.min(config.maxInputTokens, contextWindowFor(model) - OUTPUT_RESERVE);
      const windows = estTokens <= budget ? [{ from: 1, to: totalPages, pages: taggedPages }] : windowPages(taggedPages, budget);
      const windowInfo = (w) => (windows.length > 1 ? { from: w.from, to: w.to, total: totalPages } : null);
      await log(
        `${new Set(taggedPages.map((p) => p.file)).size} file(s), ${totalPages} pages, ≈${estTokens.toLocaleString()} tokens, ${windows.length} window(s). Segregating…`,
        { status: "segregating" }
      );

      // Never wipe clauses a person added by hand — those aren't the model's
      // to reproduce, so a re-extraction can't recreate them.
      if (!resume) await Clause.deleteMany({ tenderId, source: { $ne: "manual" } });

      // A pass counts as already-done only if every window succeeded.
      const passOk = (category, pass) => windows.every((w) => {
        const latest = priorRuns.filter((r) => r.category === category && r.pass === pass &&
          r.provider === provider && r.model === model && r.window === `p${w.from}-p${w.to}`).at(-1);
        return latest && !latest.error;
      });

      // ---- 3. Per category ----------------------------------------------------
      const summary = {};
      let allExtractsReused = resume && !forced;
      const stamp = () => new Date().toLocaleTimeString("en-IN", { hour12: false });
      for (const category of categories) {
        const alreadyDone = resume && !forced && passOk(category, "extract");
        if (alreadyDone) {
          const existing = await Clause.find({ tenderId, category }).lean();
          summary[category] = summarise(existing);
          await Tender.updateOne({ _id: tenderId }, { $set: { [`summary.${category}`]: summary[category] } });
          await log(`${category}: already done (resumed) — ${existing.length} items kept`);
          continue;
        }
        allExtractsReused = false;
        // Same here: clear this category's machine-extracted leftovers before
        // redoing it, but keep anything a person captured into it by hand.
        if (resume) await Clause.deleteMany({ tenderId, category, source: { $ne: "manual" } });

        const learnedQuestions = await buildLearnedQuestions(category);
        if (learnedQuestions.length) await note(`${category}: prompt includes ${learnedQuestions.length} question(s) this team has asked before`);

        // What the other categories of this tender already hold, so this one
        // doesn't re-extract it. Queried per category rather than once up
        // front: categories save as they finish, so each later category sees
        // everything captured before it (and a resumed one sees them all).
        const otherCategoryItems = await Clause.find(
          { tenderId, category: { $ne: category } },
          { category: 1, title: 1, page: 1, sourceFile: 1 }
        ).lean();
        const otherForPrompt = otherCategoryItems.map((c) => ({
          category: c.category,
          title: c.title,
          page: toGlobal ? toGlobal(c.sourceFile, c.page) ?? c.page : c.page,
        }));
        if (otherForPrompt.length) await note(`${category}: told about ${otherForPrompt.length} item(s) already captured under other categories`);

        let found = [];

        // Extract pass
        for (const w of windows) {
          const docText = renderPages(w.pages);
          const { system, user } = extractionPrompt(category, docText, windowInfo(w), learnedQuestions, otherForPrompt);
          await note(`${category} extract: attempt 1 started`);
          await log(`${category}: extract ${w.from}-${w.to} — calling ${provider}/${model}… (started ${stamp()})`);
          const run = await callModel({ provider, model, system, user, category, pass: "extract", schema: EXTRACTION_SCHEMA, note });
          let normalised;
          try {
            assertRun(run);
            if (!Array.isArray(run.json.items)) throw new Error(`${category}: extraction returned no items array`);
            normalised = normalise(run.json.items, category, "extract", model, toLocal);
          } catch (err) {
            run.record.error ||= err.message;
          }
          await Tender.updateOne({ _id: tenderId }, { $push: { runs: { ...run.record, window: `p${w.from}-p${w.to}` } } });
          assertRun(run);
          await note(`${category} extract: completed, ${run.json.items?.length ?? 0} raw items in ${Math.round(run.record.durationMs / 1000)}s`);
          found.push(...normalised);
          await log(`${category}: extract ${w.from}-${w.to} → ${run.json.items?.length ?? 0} items`);
        }
        // No de-duplication: everything the model returned is kept as-is.
        // (With multiple windows this means a clause in the overlap zone can
        // appear twice — the user prefers seeing it twice to losing it.)

        found.sort((a, b) => a.page - b.page || (a.clauseRef || "").localeCompare(b.clauseRef || ""));
        if (found.length) await Clause.insertMany(found.map((c) => ({ ...c, tenderId })));
        summary[category] = summarise(found);
        // Publish this category's count immediately — the UI shows finished
        // categories while the rest are still running, not only at the end.
        await Tender.updateOne({ _id: tenderId }, { $set: { [`summary.${category}`]: summary[category] } });
      }

      let verificationRan = false;
      if (provider === "openai" && verify) {
        verificationRan = await verifyTender(tenderId, { taggedPages, totalPages, toGlobal, toLocal, priorRuns, allExtractsReused, log, note });
        // The audit can add findings and refine existing ones in any category.
        for (const category of CATEGORY_KEYS) summary[category] = summarise(await Clause.find({ tenderId, category }).lean());
      }

      // Categories not in this run (a forced partial redo) keep their existing
      // data — the summary must still reflect it or the UI tabs show 0.
      for (const category of CATEGORY_KEYS) {
        if (summary[category]) continue;
        summary[category] = summarise(await Clause.find({ tenderId, category }).lean());
      }

      // ---- 4. Overview pass — runs LAST, after every category has its own
      // detailed clause-by-clause data to draw on. Working from raw page text
      // alone, this pass was unreliable at transcribing a value into its field
      // even when it clearly found and cited the right page (e.g. would write
      // "EMD is Rs. 10,66,000" in its free-text notes but leave the emdAmount
      // field blank) — while category extraction, focused on one thing at a
      // time, reliably gets it (financial: "EMD Amount" = 1,066,000 INR, found
      // independently on 4 different pages). Handing those already-verified
      // findings to the overview pass as grounding fixes exactly that gap,
      // without asking it to just trust them blindly over its own reading.
      if (allExtractsReused && !verificationRan && priorRuns.some((r) => r.pass === "overview" && !r.error) && tender.overview?.referenceNumber !== undefined) {
        await log("Overview already extracted (resumed)");
      } else {
        const priorFindings = await buildOverviewHints(tenderId, toGlobal);
        await runOverview(tenderId, { provider, model, firstWindow: windows[0], toLocal, priorFindings });
        await log("Overview extracted");
      }

      await log("Done", { status: "done", summary });
      return summary;
    } catch (err) {
      console.error(`[segregate ${tenderId}] FAILED`, err);
      await Tender.updateOne({ _id: tenderId }, { $set: { status: "failed", error: err.message, progress: "Failed" } });
      throw err;
    }
  } finally {
    activeJobs.delete(key);
  }
}

/**
 * Re-run ONLY the overview pass — one cheap LLM call (~80k in / ~2k out) —
 * using the already-stored pages and the already-extracted clauses as hints.
 * Touches nothing else: no clause is read for writing, `runs`/`summary`/
 * status are left alone (one "overview" run record is appended so cost is
 * still accounted for). For when the overview came back mostly empty but
 * the category extraction is fine and not worth re-paying for.
 */
export async function refreshOverview(tenderId, { provider, model } = {}) {
  const key = String(tenderId);
  if (activeJobs.has(key)) throw new Error("Segregation is already running for this tender");
  activeJobs.set(key, { startedAt: Date.now(), kind: "overview" });
  try {
    const tender = await Tender.findById(tenderId).lean();
    if (!tender) throw new Error("Tender not found");
    if (!tender.pages?.length) throw new Error("No parsed pages stored for this tender — run segregation first");
    provider ||= tender.provider || config.defaultProvider;
    model ||= (provider === tender.provider ? tender.model : null) || defaultModelFor(provider);

    const { taggedPages, pageIndex, totalPages, toGlobal } = rehydratePages(
      tender.pages.map((p) => ({ file: p.file, page: p.page, text: p.text, links: p.links || [], ocr: p.ocr }))
    );
    const toLocal = (g) => pageIndex[g];
    const estTokens = estimateTokens(renderPages(taggedPages));
    const budget = Math.min(config.maxInputTokens, contextWindowFor(model) - OUTPUT_RESERVE);
    const windows = estTokens <= budget ? [{ from: 1, to: totalPages, pages: taggedPages }] : windowPages(taggedPages, budget);

    const priorFindings = await buildOverviewHints(tenderId, toGlobal);
    await Tender.updateOne({ _id: tenderId }, { $push: { events: `${new Date().toISOString()} overview refresh: attempt 1 started (${priorFindings.length} hints from extracted clauses)` } });
    const before = tender.overview || {};
    await runOverview(tenderId, { provider, model, firstWindow: windows[0], toLocal, priorFindings });
    const after = (await Tender.findById(tenderId, { overview: 1 }).lean())?.overview || {};
    const filled = OVERVIEW_FIELD_KEYS_LIST.filter((k) => after[k]).length;
    const wasFilled = OVERVIEW_FIELD_KEYS_LIST.filter((k) => before[k]).length;
    await Tender.updateOne({ _id: tenderId }, { $push: { events: `${new Date().toISOString()} overview refresh: completed — ${filled}/${OVERVIEW_FIELD_KEYS_LIST.length} fields filled (was ${wasFilled})` } });
    return after;
  } finally {
    activeJobs.delete(key);
  }
}

/**
 * The questions this team has actually had to ask the chatbot, for this
 * category, most-asked first. Fed into the extraction prompt so a new tender
 * answers them up front instead of being interrogated afterwards. Capped so
 * a growing bank can't quietly inflate every extraction prompt.
 */
async function buildLearnedQuestions(category, limit = 12) {
  try {
    // Summary keys first: the team has said these must be on every summary,
    // so extraction should always capture the clause that answers them.
    const keys = await SummaryKey.find({ category }).sort({ createdAt: 1 }).lean();
    const rows = await AskedQuestion.find({ category }).sort({ asked: -1, lastAskedAt: -1 }).limit(limit).lean();
    const seen = new Set();
    return [...keys.map((k) => k.question), ...rows.map((r) => r.text)]
      .filter((q) => q && !seen.has(q.toLowerCase()) && seen.add(q.toLowerCase()));
  } catch (e) {
    console.warn(`[segregate] could not load learned questions: ${e.message}`);
    return [];
  }
}

const summarise = (list) => ({
  total: list.length,
  critical: list.filter((c) => c.importance === "critical").length,
  conflicts: list.filter((c) => c.clauseStatus === "CONFLICT").length,
  fromVerify: list.filter((c) => c.source === "verify").length,
  corrected: list.filter((c) => c.correctedByVerify).length,
});

// Known overview fields + a few observed near-miss names the model has
// produced despite the prompt asking for exact field names (schema isn't in
// strict mode, so this kind of drift can still happen) — mapped back rather
// than silently dropped. Anything else unrecognised is dropped, not guessed.
const OVERVIEW_FIELD_KEYS_LIST = [
  "tenderTitle", "referenceNumber", "issuingAuthority", "location", "scopeSummary",
  "contractPeriod", "estimatedValue", "tenderFee", "emdAmount", "emdExemptions",
  "preBidMeeting", "clarificationDeadline", "bidSubmissionStart", "bidSubmissionEnd", "bidOpeningDate",
];
const OVERVIEW_FIELD_KEYS = new Set(OVERVIEW_FIELD_KEYS_LIST);
const CITATION_KEY_ALIASES = {
  bidOpening: "bidOpeningDate",
  bidOpeningTime: "bidOpeningDate",
  emdExemption: "emdExemptions",
  estimatedBidValue: "estimatedValue",
  estimatedCost: "estimatedValue",
};

// A bare currency symbol/prefix with no actual figure ("Rs.", "INR", "₹") is
// worse than an empty field — it looks populated but tells the executive
// nothing. Strip it so an empty state (flagged in the UI) is what shows.
const CURRENCY_ONLY = /^(rs\.?|inr|usd|₹|\$)\s*[:.]?\s*$/i;
function sanitiseOverview(raw) {
  const out = {};
  for (const key of OVERVIEW_FIELD_KEYS) {
    const v = str(raw[key]);
    out[key] = CURRENCY_ONLY.test(v) ? "" : v;
  }
  out.notes = str(raw.notes);
  return out;
}

// Pull already-extracted clauses that look relevant to an overview field
// (EMD, estimated value, fee, key dates, contract period) and format them as
// compact grounding for the overview prompt. Read-only — never touches
// Clause documents, only reads them.
const OVERVIEW_HINT_KEYWORDS = /emd|earnest|estimated value|estimated bid|tender fee|processing fee|pre-?bid|clarification|bid submission|bid opening|bid validity|contract period|completion period|mobilization period/i;
async function buildOverviewHints(tenderId, toGlobal) {
  const all = await Clause.find({ tenderId }, { title: 1, criterion: 1, threshold: 1, unit: 1, amount: 1, deadline: 1, page: 1, sourceFile: 1, category: 1 }).lean();
  const relevant = all.filter((c) => OVERVIEW_HINT_KEYWORDS.test(`${c.title} ${c.criterion}`));
  return relevant.map((c) => {
    const bits = [c.title];
    if (c.threshold) bits.push(`threshold=${c.threshold}${c.unit ? " " + c.unit : ""}`);
    if (c.amount) bits.push(`amount=${c.amount}`);
    if (c.deadline) bits.push(`deadline=${c.deadline}`);
    return `- [${c.category}, GLOBAL PAGE ${toGlobal(c.sourceFile, c.page)} (${c.sourceFile} p.${c.page})] ${bits.join(", ")}`;
  });
}

async function runOverview(tenderId, { provider, model, firstWindow, toLocal, priorFindings }) {
  if (!firstWindow) return;
  const docText = renderPages(firstWindow.pages);
  const { system, user } = overviewPrompt(docText, priorFindings);
  const run = await callModel({ provider, model, system, user, category: "overview", pass: "overview", schema: OVERVIEW_SCHEMA });
  if (!run.record.error && typeof run.json?.referenceNumber !== "string") run.record.error = "Overview returned an incomplete result";
  await Tender.updateOne({ _id: tenderId }, { $push: { runs: run.record } });
  assertRun(run);
  if (run.json && Object.keys(run.json).length) {
    const citations = {};
    for (const [rawKey, globalPage] of Object.entries(run.json.citations || {})) {
      const field = OVERVIEW_FIELD_KEYS.has(rawKey) ? rawKey : CITATION_KEY_ALIASES[rawKey];
      if (!field || !int(globalPage)) continue;
      const loc = toLocal(int(globalPage));
      if (loc) citations[field] = `${loc.file}#${loc.page}`;
    }
    await Tender.updateOne({ _id: tenderId }, { $set: { overview: { ...sanitiseOverview(run.json), citations } } });
  }
}

function assertRun(run) {
  if (run.record.error) throw new Error(`${run.record.category} ${run.record.pass}: ${run.record.error}`);
}

/** One independent cross-category audit per source window, after extraction. */
async function verifyTender(tenderId, { taggedPages, totalPages, toGlobal, toLocal, priorRuns, allExtractsReused, log, note }) {
  const provider = "openai";
  const model = config.openai.verifyModel;
  const clauses = await Clause.find({ tenderId }).lean();
  const findingFields = Object.keys(EXTRACTION_SCHEMA.properties.items.items.properties);
  const findings = JSON.stringify(clauses.map((c) => ({
    clauseId: String(c._id), category: c.category, source: c.source,
    ...Object.fromEntries(findingFields.map((key) => [key, c[key] ?? ""])),
    page: toGlobal(c.sourceFile, c.page), pageEnd: toGlobal(c.sourceFile, c.pageEnd || c.page),
  })));
  const overhead = estimateTokens(auditPrompt("", findings).user) + 10000;
  const budget = Math.min(config.maxInputTokens, contextWindowFor(model) - OUTPUT_RESERVE) - overhead;
  if (budget < 4000) throw new Error("Extracted findings exceed the verification context budget");
  const windows = estimateTokens(renderPages(taggedPages)) <= budget
    ? [{ from: 1, to: totalPages, pages: taggedPages }] : windowPages(taggedPages, budget);
  if (allExtractsReused && windows.every((w) => {
    const latest = priorRuns.filter((r) => r.pass === "verify" && r.provider === provider &&
      r.model === model && r.window === `p${w.from}-p${w.to}`).at(-1);
    return latest && !latest.error;
  })) {
    await log("Astra verification already completed (resumed)");
    return false;
  }
  const byId = new Map(clauses.map((c) => [String(c._id), c]));
  const identity = (c) => JSON.stringify([c.category, c.sourceFile, c.page, c.clauseRef, c.title]);
  const known = new Set(clauses.map(identity));
  for (const w of windows) {
    await log(`all: verify ${w.from}-${w.to} — calling ${provider}/${model}…`);
    const { system, user } = auditPrompt(renderPages(w.pages), findings);
    const run = await callModel({ provider, model, system, user, category: "all", pass: "verify", schema: AUDIT_SCHEMA, note });
    try {
      assertRun(run);
      if (!Array.isArray(run.json.missing) || !Array.isArray(run.json.corrections)) throw new Error("Verification returned an incomplete result");
      // Validate all changes before writing this window's results.
      const missing = run.json.missing.map((item) => {
        if (!CATEGORY_KEYS.includes(item.category)) throw new Error("Verification returned an invalid category");
        return normaliseOne(item, item.category, "verify", model, toLocal);
      });
      const corrections = run.json.corrections.map(({ clauseId, item }) => {
        const original = byId.get(clauseId);
        if (!original || original.source === "manual") throw new Error("Verification referenced an unknown or manual finding");
        return { clauseId, item: { ...normaliseOne(item, original.category, original.source, model, toLocal), correctedByVerify: true } };
      });
      let added = 0;
      for (const item of missing) {
        const key = identity(item);
        if (known.has(key)) continue; // rerunning a partially completed audit must not add the same finding again
        await Clause.create({ ...item, tenderId });
        known.add(key);
        added++;
      }
      for (const { clauseId, item } of corrections) await Clause.updateOne({ _id: clauseId, tenderId }, { $set: item });
      await note(`Astra verification ${w.from}-${w.to}: ${added} added, ${corrections.length} refined${run.json.notes ? ` — ${run.json.notes}` : ""}`);
    } catch (err) {
      run.record.error ||= err.message;
      throw err;
    } finally {
      await Tender.updateOne({ _id: tenderId }, { $push: { runs: { ...run.record, window: `p${w.from}-p${w.to}` } } });
    }
  }
  return true;
}

async function callModel({ provider, model, system, user, category, pass, schema, note }) {
  const t0 = Date.now();
  const settings = pass === "extract" ? config[provider]?.extract || {}
    : pass === "verify" ? { maxTokens: config.openai.extract.maxTokens, reasoningEffort: config.openai.verifyReasoning } : {};
  try {
    const res = await withRetry(() => completeJson({ provider, model, system, user, schema, ...settings }), {
      onAttemptFailed: (e, attempt, willRetry) =>
        note?.(`${category} ${pass}: attempt ${attempt} failed after ${Math.round((Date.now() - t0) / 1000)}s — ${String(e.message).split("\n")[0].slice(0, 320)}${willRetry ? ` → retrying (attempt ${attempt + 1}, full prompt re-sent)` : ""}`),
    });
    const json = res.json || {};
    const clausesFound = Array.isArray(json.items) ? json.items.length : Array.isArray(json.missing) ? json.missing.length + (json.corrections?.length || 0) : 0;
    return {
      json,
      record: {
        provider, model, category, pass,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        reasoningTokens: res.usage.reasoningTokens || undefined,
        cachedInputTokens: res.usage.cachedInputTokens || undefined,
        reasoningEffort: settings.reasoningEffort,
        durationMs: Date.now() - t0,
        clausesFound,
      },
    };
  } catch (err) {
    return {
      json: {},
      record: { provider, model, category, pass, ...err.usage, durationMs: Date.now() - t0, clausesFound: 0, error: err.message },
    };
  }
}

function normalise(items, category, source, model, toLocal) {
  return (items || [])
    .filter((i) => i && (i.verbatim || i.requirementDescription || i.summary))
    .map((i) => normaliseOne(i, category, source, model, toLocal));
}

// The model sometimes fills `verbatim` with a one-word answer ("Yes") instead
// of a quotation — seen on an entire category at once. Such a value would
// display as a bogus quote; treat it as absent (the item itself is kept).
const PLACEHOLDER = /^(yes|no|n\/?a|none|nil|null|-+|\.+)$/i;
const realQuote = (v) => (v.length >= 20 && !PLACEHOLDER.test(v) ? v : "");

function normaliseOne(i, category, source, model, toLocal) {
  const loc = toLocal(int(i.page));
  const locEnd = i.pageEnd ? toLocal(int(i.pageEnd)) : loc;
  if (!loc || !locEnd) throw new Error(`Finding "${str(i.title)}" cites an unknown source page`);
  return {
    category,
    source,
    model,
    sourceFile: loc?.file || "",
    clauseRef: str(i.clauseRef),
    title: str(i.title) || str(i.summary).slice(0, 80),
    page: loc?.page || 0,
    pageEnd: (locEnd?.file === loc?.file ? locEnd?.page : loc?.page) || loc?.page || 0,
    verbatim: realQuote(str(i.verbatim)),
    requirementDescription: str(i.requirementDescription),
    summary: str(i.summary),
    importance: ["critical", "high", "medium", "low"].includes(i.importance) ? i.importance : "medium",
    deadline: str(i.deadline),
    amount: str(i.amount),
    link: str(i.link),
    timePeriod: str(i.timePeriod),
    measurementPeriod: str(i.measurementPeriod),
    applicability: str(i.applicability),
    exception: str(i.exception),
    criterion: str(i.criterion),
    threshold: str(i.threshold),
    unit: str(i.unit),
    comparator: str(i.comparator) || "n/a",
    evidenceRequired: str(i.evidenceRequired),
    mandatoryStatus: ["MANDATORY", "CONDITIONAL", "OPTIONAL", "NOT_SPECIFIED"].includes(i.mandatoryStatus) ? i.mandatoryStatus : "",
    clauseStatus: ["EXPLICIT", "CONDITIONAL", "CONFLICT"].includes(i.clauseStatus) ? i.clauseStatus : "EXPLICIT",
    conflictNote: str(i.conflictNote),
    flags: Array.isArray(i.flags) ? i.flags.map(str).filter(Boolean) : [],
    correctedByVerify: false,
  };
}

const str = (v) => (v == null ? "" : String(v).trim());
const int = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
};
