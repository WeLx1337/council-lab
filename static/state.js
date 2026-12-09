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
export const ENABLE_SECONDARY_PACKS = true;

export const LS_KEY = "cl_gemini_api_key";
export const LS_GROQ_KEY = "cl_groq_api_key";
export const LS_CLOUD_PROV = "cl_cloud_provider";
export const LS_ENGINE_MODE = "cl_engine_mode";
export const LS_TEMPLATE = "cl_template_id";
export const LS_LANG = "cl_lang";
export const LS_THEME = "cl_theme";
export const LS_RUNS = "cl_saved_runs_v1";
export const LS_TUTORIAL = "cl_tutorial_seen";
export const LS_LICENSE = "cl_pro_license";
export const LS_BRAND = "cl_white_label";
export const LS_SUB_TOKEN = "cl_sub_token";
export const LS_SIMPLE_MODE = "cl_advanced_open";
export const LS_HERO_DISMISSED = "cl_hero_dismissed";
export const LS_METRICS = "cl_metrics";
export const LS_TRIAL_TOKEN = "cl_trial_token";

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
  lang: safeStorageGetWithLegacy(LS_LANG, "hc_lang") === "en" ? "en" : "ar",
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
  proGateEnabled: false,
  proUnlocked: false,
  licenseKey: safeStorageGet(LS_LICENSE, ""),
  whiteLabel: safeStorageGet(LS_BRAND, "Council Lab"),
  subscriptionToken: safeStorageGet(LS_SUB_TOKEN, ""),
  subscription: {
    active: false,
    creditsBalance: 0,
    remaining: 0,
    quota: 25,
    isWhitelabel: false,
    starterPackUrl: "",
    founderPackUrl: "",
    checkoutUrl: "",
    allowDemoSubscribe: false,
  },
  trial: {
    enabled: false,
    token: safeStorageGet(LS_TRIAL_TOKEN, ""),
    sessionsTotal: 2,
    sessionsUsed: 0,
    sessionsRemaining: 2,
    activeCallsRemaining: 0,
  },
  apiKey: safeStorageGetWithLegacy(LS_KEY, "hc_gemini_api_key", ""),
  groqKey: safeStorageGetWithLegacy(LS_GROQ_KEY, "hc_groq_api_key", ""),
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
