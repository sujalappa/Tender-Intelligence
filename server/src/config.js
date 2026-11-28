import "dotenv/config";

const bool = (v, d) => (v === undefined ? d : /^(1|true|yes)$/i.test(v));

export const config = {
  port: Number(process.env.PORT || 4000),
  mongoUri: process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/tender_intel",
  defaultProvider: process.env.DEFAULT_PROVIDER || "openai",
  openai: {
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL || "gpt-6.2-sol",
    reasoningEffort: process.env.OPENAI_REASONING_EFFORT || "medium",
    maxTokens: Number(process.env.OPENAI_MAX_TOKENS || 40000),
    extract: {
      maxTokens: Number(process.env.OPENAI_EXTRACT_MAX_TOKENS || 80000),
      reasoningEffort: process.env.OPENAI_EXTRACT_REASONING || "medium",
    },
    verifyModel: process.env.OPENAI_VERIFY_MODEL || "gpt-6.2-astra",
    verifyReasoning: process.env.OPENAI_VERIFY_REASONING || "high",
    interpretModel: process.env.OPENAI_INTERPRET_MODEL || "gpt-6.2-astra",
  },
  verifyPass: bool(process.env.VERIFY_PASS, true),
  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
    thinkingLevel: process.env.GEMINI_THINKING_LEVEL || "low",
  },
  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY,
    model: process.env.OPENROUTER_MODEL || "deepseek/deepseek-v4.1-flash-1017",
    siteUrl: process.env.OPENROUTER_SITE_URL || "http://localhost:5173",
    appName: process.env.OPENROUTER_APP_NAME || "Tender Intelligence",
    // Real output for a category extract/verify pass has topped out around
    // 25-30k tokens; leaving max_tokens unset lets OpenRouter pre-authorize
    // credit against the model's full capacity (seen: 131072) instead of
    // what a call will realistically use, which trips a 402 on a modest
    // balance even though the call would have cost a fraction of that.
    maxTokens: Number(process.env.OPENROUTER_MAX_TOKENS || 40000),
    // DeepSeek v4 (and most models OpenRouter routes to) support the unified
    // `reasoning` param — extended thinking before the structured JSON is
    // written. "low"/"medium"/"high" (OpenRouter's own scale), or "none" to
    // omit the param entirely. Reasoning tokens are billed as output tokens
    // and count against max_tokens, so a caller with a small maxTokens cap
    // (chat) should ask for "low", not this default meant for the deep
    // extraction/verify passes.
    reasoningEffort: process.env.OPENROUTER_REASONING_EFFORT || "medium",
    // Per-pass settings for segregation. Thinking is billed as output and
    // shares max_tokens with the JSON reply, so a 40k cap with thinking on
    // ran out before the clause list was finished — even on a 14-page
    // tender — and every retry hit the same wall. These are separate env
    // vars on purpose: OPENROUTER_MAX_TOKENS is set to 40000 in existing
    // deployments and still governs everything else.
    extract: {
      maxTokens: Number(process.env.OPENROUTER_EXTRACT_MAX_TOKENS || 80000),
      reasoningEffort: process.env.OPENROUTER_EXTRACT_REASONING || "medium",
    },
  },
  auth: {
    // Changing this invalidates every existing session, which is the intended
    // way to force everyone to sign in again.
    jwtSecret: process.env.JWT_SECRET || "dev-only-insecure-secret-change-me",
    sessionDays: Number(process.env.SESSION_DAYS || 7),
    // Only set this true behind HTTPS — a `secure` cookie is silently dropped
    // over plain http, which looks like "login succeeds then bounces back".
    cookieSecure: bool(process.env.COOKIE_SECURE, false),
    // The client and API sitting on different registrable domains (e.g.
    // bhushilp.com on Vercel, api-onrender-domain.com for the API) makes
    // every fetch() call cross-site, not just cross-origin. SameSite=Lax
    // (the default, right for same-site deploys) is silently NOT sent on a
    // cross-site fetch/XHR — only on a top-level navigation — so login would
    // 200 with a Set-Cookie header that the browser then refuses to attach
    // to the next request, and every authenticated call looks logged-out
    // with no visible error. SameSite=None fixes that but requires Secure,
    // so this also forces cookieSecure on when set.
    crossSiteCookies: bool(process.env.COOKIE_CROSS_SITE, false),
    // Where the UI is served from. Must list concrete origins (not "*"),
    // because a browser refuses to send cookies to a wildcard origin. Add the
    // machine's LAN address here when other people start using it, e.g.
    // ALLOWED_ORIGINS="http://localhost:5173,http://192.168.1.20:5173"
    allowedOrigins: (process.env.ALLOWED_ORIGINS || "http://localhost:5173,http://127.0.0.1:5173")
      .split(",").map((s) => s.trim()).filter(Boolean),
    // SUPERADMINS="Name:email@x.com:password,Name2:email2@x.com:password2"
    // Seeded on boot if the email doesn't already exist. Everyone else is
    // created by a super admin from the Users page.
    superAdmins: (process.env.SUPERADMINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const [name, email, ...rest] = entry.split(":");
        return { name: name?.trim(), email: email?.trim().toLowerCase(), password: rest.join(":") };
      })
      .filter((s) => s.name && s.email && s.password),
  },
  // TypeSafe Jev, used to weigh the readings of a clause the "Interpret"
  // button produces (see services/interpret.js). Called through OpenRouter's
  // System One endpoint on the OpenRouter key by default; set
  // TYPESAFE_API_KEY to call TypeSafe directly instead.
  typesafe: {
    enabled: bool(process.env.TYPESAFE_SCORING_ENABLED, false),
    apiKey: process.env.TYPESAFE_API_KEY,
    model: process.env.TYPESAFE_MODEL || (process.env.TYPESAFE_API_KEY ? "jev-latest" : "typesafe/jev-1.13"),
  },
  // Transcribe scanned pages with Sol; text layers are used directly.
  // OpenRouter/Mistral remains available through OCR_PROVIDER=openrouter.
  // OCR_MAX_PAGES bounds the number of pages sent per run, not a dollar limit.
  ocr: {
    provider: process.env.OCR_PROVIDER || "openai",
    openaiModel: process.env.OPENAI_OCR_MODEL || "gpt-6.2-sol",
    enabled: bool(process.env.OCR_ENABLED, true),
    maxPages: Number(process.env.OCR_MAX_PAGES || 300),
    // Only carries the request; the page text comes from Mistral's parser.
    model: process.env.OCR_MODEL || "deepseek/deepseek-v4-flash",
  },
  maxInputTokens: Number(process.env.MAX_INPUT_TOKENS || 800000),
  followLinks: bool(process.env.FOLLOW_LINKS, true),
  maxLinkedDocs: Number(process.env.MAX_LINKED_DOCS || 8),
  maxLinkedMb: Number(process.env.MAX_LINKED_MB || 60),
  // Per-call LLM request timeout. Measured real successful calls on a large
  // (85k-token) document with the depth-standard extraction prompt have
  // taken up to ~16 minutes — this must sit comfortably above that or it
  // kills genuinely-working requests. Aborting client-side also does NOT
  // reliably cancel the request server-side (verified: aborted OpenRouter
  // requests kept counting against available credits, causing subsequent
  // calls to fail with 402 "exceeds available credits given in-flight
  // requests") — so this is a last-resort ceiling for a truly dead
  // connection, not a knob to make things "fail fast."
  llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS || 20 * 60 * 1000),
  // A tender stuck in parsing/segregating with no progress update for this
  // long is treated as abandoned (e.g. the server restarted mid-run and the
  // dangling promise never got to write "failed") — re-run is then allowed
  // even without an explicit force flag, instead of being 409'd forever.
  staleRunMs: Number(process.env.STALE_RUN_MS || 6 * 60 * 1000),
};
