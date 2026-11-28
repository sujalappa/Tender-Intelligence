import { useEffect, useState } from "react";
import { api } from "../api.js";
import { DEFAULT_LLM } from "../modelDefaults.js";

// Alternative gateway models remain available for explicitly selected runs.
export const OPENROUTER_MODELS = [
  { id: "deepseek/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash 1017" },
  { id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash — z-ai/glm-5.3-flash" },
  { id: "minimax/minimax-m3.1-flash", label: "MiniMax M3.1 Flash — minimax/minimax-m3.1-flash" },
];

/**
 * Provider + model selector. value = { provider, model }
 */
export default function ModelPicker({ value, onChange }) {
  const [meta, setMeta] = useState(null);

  useEffect(() => {
    api.models().then((m) => {
      setMeta(m);
      if (!value.provider) onChange({ ...value, ...DEFAULT_LLM });
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!meta) return <span className="muted small">Loading models…</span>;

  const provider = value.provider || DEFAULT_LLM.provider;
  const providerMeta = meta[provider] || {};
  const setProvider = (p) => onChange({ ...value, provider: p, model: defaultModel(meta, p) });
  // A tender analysed with a model that's no longer in the list keeps it as
  // an option, so re-running it doesn't silently switch models.
  const available = provider === "openrouter" ? OPENROUTER_MODELS : (providerMeta.models || []).map((id) => ({
    id, label: id === "gpt-6.2-sol" ? "GPT-6.2 Sol (recommended)" : id === "gpt-6.2-astra" ? "GPT-6.2 Astra" : id,
  }));
  const options = value.model && !available.some((m) => m.id === value.model)
    ? [...available, { id: value.model, label: `${value.model} (used last time)` }] : available;

  return (
    <div className="model-picker">
      <label>
        Provider
        <select value={provider} onChange={(e) => setProvider(e.target.value)}>
          <option value="openai" disabled={!meta.openai?.configured}>OpenAI (direct){meta.openai?.configured ? "" : " – no key"}</option>
          <option value="gemini" disabled={!meta.gemini.configured}>Gemini (direct){meta.gemini.configured ? "" : " – no key"}</option>
          <option value="openrouter" disabled={!meta.openrouter.configured}>OpenRouter{meta.openrouter.configured ? "" : " – no key"}</option>
        </select>
      </label>
      <label>
        Model
        <select value={value.model || defaultModel(meta, provider)} onChange={(e) => onChange({ ...value, model: e.target.value })}>
          {options.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      {provider === "openai" && providerMeta.verify && <span className="muted small">Independent verification: {providerMeta.verifyModel}</span>}
      {providerMeta.error && <span className="error small">{providerMeta.error}</span>}
    </div>
  );
}

function defaultModel(meta, provider) {
  if (provider === DEFAULT_LLM.provider) return DEFAULT_LLM.model;
  if (provider === "openrouter") return meta.openrouter.default || OPENROUTER_MODELS[0].id;
  return meta[provider]?.default || "";
}
