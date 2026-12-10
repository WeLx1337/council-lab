/**
 * Shared client state, safe localStorage helpers, and DOM utilities.
 */

import { I18N } from "./i18n.js";

export const DEFAULT_MODELS = [
  { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite (Fast & Cost-Efficient)" },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash (High Reasoning)" },
  { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash (Secondary Fallback)" },
];

export const ENABLE_WEBGPU = true;

export const LS_KEY = "cl_gemini_api_key";
export const LS_GROQ_KEY = "cl_groq_api_key";
export const LS_OPENAI_KEY = "cl_openai_api_key";
export const LS_OPENROUTER_KEY = "cl_openrouter_api_key";
export const LS_ANTHROPIC_KEY = "cl_anthropic_api_key";
export const LS_CLOUD_PROV = "cl_cloud_provider";
export const LS_ENGINE_MODE = "cl_engine_mode";
export const LS_TEMPLATE = "cl_template_id";
export const LS_LANG = "cl_lang";
export const LS_THEME = "cl_theme";
export const LS_RUNS = "cl_saved_runs_v1";
export const LS_TUTORIAL = "cl_tutorial_seen";
export const LS_SIMPLE_MODE = "cl_advanced_open";
export const LS_HERO_DISMISSED = "cl_hero_dismissed";
export const LS_METRICS = "cl_metrics";
export const LS_WEB_SEARCH = "cl_web_search";
export const LS_WEBLLM_MODEL = "cl_webllm_model";
export const LS_WEBLLM_MANUAL = "cl_webllm_manual";

const savedLanguage = safeStorageGetWithLegacy(LS_LANG, "hc_lang", "");

export const $ = (id) => document.getElementById(id);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export function safeStorageGet(key, fallback = "") {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

export function safeStorageGetWithLegacy(key, legacyKey, fallback = "") {
  const val = safeStorageGet(key, "");
  if (val) return val;
  return safeStorageGet(legacyKey, fallback);
}

export function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export const state = {
  lang: savedLanguage === "en" || savedLanguage === "ar"
    ? savedLanguage
    : document.documentElement.lang === "ar"
      ? "ar"
      : "en",
  theme: safeStorageGetWithLegacy(LS_THEME, "hc_theme") || (window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark"),
  templateId: (() => {
    const saved = safeStorageGet(LS_TEMPLATE, "startup");
    if (saved === "dialogue_illusion") return "startup";
    if (saved === "headspace") return "inner_voices";
    return saved;
  })(),
  personas: [],
  webgpuSupported: false,
  engineMode: "batched-api",
  backendAvailable: true,
  hasServerKey: false,
  serverRunsEnabled: false,
  webgpuProfile: null,
  webllmModelAuto: true,
  webSearchEnabled: safeStorageGet(LS_WEB_SEARCH, "false") === "true",
  apiKey: safeStorageGetWithLegacy(LS_KEY, "hc_gemini_api_key", ""),
  groqKey: safeStorageGetWithLegacy(LS_GROQ_KEY, "hc_groq_api_key", ""),
  openaiKey: safeStorageGet(LS_OPENAI_KEY, ""),
  openrouterKey: safeStorageGet(LS_OPENROUTER_KEY, ""),
  anthropicKey: safeStorageGet(LS_ANTHROPIC_KEY, ""),
  cloudProvider: safeStorageGetWithLegacy(LS_CLOUD_PROV, "hc_cloud_provider", "gemini"),
  runId: null,
  status: "idle",
  loopActive: false,
  pauseRequested: false,
  _resumeResolve: null,
  stopRequested: false,
  activeVoiceIdx: null,
  models: DEFAULT_MODELS,
  batchQueue: [],
  messages: [],
  renderedMsgCount: 0,
  renderedRunKey: "",
  verdict: null,
  followUps: [],
  arenaResult: null,
  tourStep: 0,
  isSharedBrief: false,
  isSampleDemo: false,
};

export const t = (key) => I18N[state.lang]?.[key] || I18N.en[key] || key;

export function getLocalRuns() {
  try {
    const raw = safeStorageGetWithLegacy(LS_RUNS, "hc_saved_runs_v1", "[]");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

export function saveLocalRuns(runs) {
  let list = runs.slice(0, 30);
  while (list.length > 0) {
    if (safeStorageSet(LS_RUNS, JSON.stringify(list))) return true;
    list.pop();
  }
  return false;
}
