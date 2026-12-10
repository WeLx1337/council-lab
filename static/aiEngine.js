/**
 * Unified AI Engine Abstraction for Council Lab
 * Supports two clean interchangeable engines:
 *   - "browser-webllm": Zero-cost local WebGPU inference via @mlc-ai/web-llm (pinned)
 *   - "batched-api":    1 cloud API call generates a full multi-voice round via a supported cloud provider
 */

const WEBLLM_CDN = "https://esm.run/@mlc-ai/web-llm@0.2.89";

export const WEBLLM_MODELS = [
  { id: "Llama-3.2-3B-Instruct-q4f32_1-MLC", label: "Llama 3.2 3B (Universal f32)" },
  { id: "Qwen2.5-3B-Instruct-q4f32_1-MLC", label: "Qwen 2.5 3B (Universal f32 · Arabic/English)" },
  { id: "Llama-3.2-1B-Instruct-q4f32_1-MLC", label: "Llama 3.2 1B (Low-memory f32 · ~0.9 GB)" },
  { id: "Llama-3.2-3B-Instruct-q4f16_1-MLC", label: "Llama 3.2 3B (Fast f16)" },
  { id: "Qwen2.5-3B-Instruct-q4f16_1-MLC", label: "Qwen 2.5 3B (Fast f16 · Arabic/English)" },
];

export const GROQ_DEFAULT_URL = "https://api.groq.com/openai/v1/chat/completions";
export const OPENAI_DEFAULT_URL = "https://api.openai.com/v1/chat/completions";
export const OPENROUTER_DEFAULT_URL = "https://openrouter.ai/api/v1/chat/completions";
export const ANTHROPIC_DEFAULT_MODEL = "claude-haiku-5-5";
export const OPENAI_DEFAULT_MODEL = "gpt-4.1-mini";
export const OPENROUTER_DEFAULT_MODEL = "openai/gpt-4.1-mini";
export const GROQ_MODELS = [
  { id: "llama-3.3-70b-versatile", label: "Groq: Llama 3.3 70B Versatile" },
  { id: "llama-3.1-8b-instant", label: "Groq: Llama 3.1 8B Instant (Ultra Fast)" },
  { id: "qwen/qwen3-32b", label: "Groq: Qwen 3 32B" },
  { id: "openai/gpt-oss-20b", label: "Groq: GPT-OSS 20B (Web Search)" },
  { id: "openai/gpt-oss-120b", label: "Groq: GPT-OSS 120B (Web Search)" },
  { id: "openai/gpt-oss-safeguard-20b", label: "Groq: GPT-OSS Safeguard 20B (Web Search)" },
];
const GROQ_WEB_SEARCH_MODELS = new Set([
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-safeguard-20b",
]);

const GEMINI_FALLBACK_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
];

async function safeJson(res) {
  const txt = await res.text();
  try {
    return txt ? JSON.parse(txt) : {};
  } catch {
    const trimmed = txt.trim();
    if (/^<!doctype\s+html|^<html/i.test(trimmed)) {
      const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "HTML error page";
      return { error: `HTTP ${res.status}: ${title}` };
    }
    return { error: `HTTP ${res.status}: ${trimmed.slice(0, 180) || "Invalid server response"}` };
  }
}

function getGroundingSources(data) {
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const seen = new Set();
  return chunks
    .map((chunk) => ({
      title: String(chunk?.web?.title || chunk?.web?.uri || "").trim(),
      url: String(chunk?.web?.uri || "").trim(),
    }))
    .filter((source) => {
      if (!source.url.startsWith("https://") || seen.has(source.url)) return false;
      seen.add(source.url);
      return true;
    })
    .slice(0, 8);
}

function getUrlCitationSources(annotations) {
  const seen = new Set();
  return (Array.isArray(annotations) ? annotations : [])
    .map((annotation) => {
      const citation = annotation?.url_citation || annotation;
      return {
        title: String(citation?.title || citation?.url || "").trim(),
        url: String(citation?.url || "").trim(),
      };
    })
    .filter((source) => {
      if (!source.url.startsWith("https://") || seen.has(source.url)) return false;
      seen.add(source.url);
      return true;
    })
    .slice(0, 8);
}

function addWebSearchInstruction(messages, enabled) {
  if (!enabled) return messages;
  const instruction =
    "Use web search when current or changing facts are relevant, and cite the sources in the answer.";
  let added = false;
  const updated = messages.map((message) => {
    if (message.role !== "system" && message.role !== "developer") return message;
    added = true;
    return { ...message, content: `${message.content}\n\n${instruction}` };
  });
  return added ? updated : [{ role: "system", content: instruction }, ...updated];
}

export async function detectWebGPUSupport() {
  if (typeof navigator === "undefined" || !("gpu" in navigator) || !navigator.gpu) {
    return { supported: false, hasF16: false, reason: "navigator.gpu unavailable" };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      return { supported: false, hasF16: false, reason: "No WebGPU adapter found" };
    }
    const hasF16 = Boolean(adapter.features && adapter.features.has("shader-f16"));
    return {
      supported: true,
      hasF16,
      deviceMemory: Number(navigator.deviceMemory) || null,
      hardwareConcurrency: Number(navigator.hardwareConcurrency) || null,
      maxBufferSize: Number(adapter.limits?.maxBufferSize) || null,
      reason: hasF16 ? "WebGPU + f16 ready" : "WebGPU ready (f32 only)",
    };
  } catch (err) {
    return { supported: false, hasF16: false, reason: err?.message || "WebGPU probe failed" };
  }
}

export function recommendWebLLMModel(gpu, language = "en") {
  const isArabic = language === "ar";
  const lowMemory = (gpu?.deviceMemory && gpu.deviceMemory <= 4) ||
    (gpu?.hardwareConcurrency && gpu.hardwareConcurrency <= 4) ||
    (gpu?.maxBufferSize && gpu.maxBufferSize < 2_500_000_000);
  if (lowMemory) return "Llama-3.2-1B-Instruct-q4f32_1-MLC";
  if (gpu?.hasF16 && (!gpu.deviceMemory || gpu.deviceMemory >= 8)) {
    return isArabic ? "Qwen2.5-3B-Instruct-q4f16_1-MLC" : "Llama-3.2-3B-Instruct-q4f16_1-MLC";
  }
  return isArabic ? "Qwen2.5-3B-Instruct-q4f32_1-MLC" : "Llama-3.2-3B-Instruct-q4f32_1-MLC";
}

function repairJsonCandidate(str) {
  let out = "";
  let inString = false;
  let escape = false;
  const stack = [];

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escape) {
        out += ch;
        escape = false;
      } else if (ch === "\\") {
        out += ch;
        escape = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') {
        inString = true;
        out += ch;
      } else if (ch === "{" || ch === "[") {
        stack.push(ch === "{" ? "}" : "]");
        out += ch;
      } else if (ch === "}" || ch === "]") {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        }
        out += ch;
      } else {
        out += ch;
      }
    }
  }

  if (inString) {
    if (escape) out = out.slice(0, -1);
    out += '"';
  }
  out = out.replace(/,\s*([}\]])/g, "$1").replace(/,\s*$/, "");
  while (stack.length > 0) {
    out += stack.pop();
  }
  return out;
}

function buildTextFallbackObject(rawText) {
  const clean = String(rawText || "")
    .replace(/```(?:json)?/gi, "")
    .replace(/[{}"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const snippet = clean.slice(0, 320) || "Council summary generated.";
  return {
    headline: snippet.split(/[.!؟\n]/)[0].slice(0, 64).trim() || "Summary",
    finalDecision: snippet,
    nextSteps: [snippet],
    upsides: [snippet],
    risks: [],
    agreed: snippet,
    clashed: "Different trade-offs prioritized by each panel.",
    takeaway: snippet,
    blindSpots: [],
    weirdSparks: [],
  };
}

export function safeParseJson(rawText, expectArray = false) {
  let cleaned = String(rawText || "").trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  }

  const normalizeResult = (parsed) => {
    if (expectArray) {
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object") {
        const firstArray = Object.values(parsed).find((v) => Array.isArray(v));
        if (firstArray) return firstArray;
      }
      throw new Error("Expected a JSON array.");
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object") return parsed[0];
    throw new Error("Expected a JSON object.");
  };

  const candidates = [cleaned];
  const openChar = expectArray ? "[" : "{";
  const closeChar = expectArray ? "]" : "}";
  const start = cleaned.indexOf(openChar);
  const end = cleaned.lastIndexOf(closeChar);
  if (start !== -1) {
    if (end > start) candidates.push(cleaned.slice(start, end + 1));
    candidates.push(cleaned.slice(start));
  }
  const oStart = cleaned.indexOf("{");
  const oEnd = cleaned.lastIndexOf("}");
  if (oStart !== -1) {
    if (oEnd > oStart) candidates.push(cleaned.slice(oStart, oEnd + 1));
    candidates.push(cleaned.slice(oStart));
  }

  for (const cand of candidates) {
    try {
      return normalizeResult(JSON.parse(cand));
    } catch {
      try {
        return normalizeResult(JSON.parse(repairJsonCandidate(cand)));
      } catch {
        // try next candidate
      }
    }
  }

  throw new Error("Could not parse structured JSON from model output.");
}

function cleanSingleVoiceOutput(rawText, voiceName, allVoices = []) {
  let text = String(rawText || "").trim();
  const escapedSelf = voiceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const selfPrefixRe = new RegExp(`^(?:\\[${escapedSelf}\\]|${escapedSelf})\\s*:\\s*`, "i");
  for (let i = 0; i < 3; i++) {
    text = text.replace(selfPrefixRe, "").trim();
  }
  const otherNames = allVoices
    .map((v) => v.name)
    .filter((n) => n && n.toLowerCase() !== voiceName.toLowerCase())
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (otherNames.length > 0) {
    const cutRe = new RegExp(`\\n\\s*(?:\\[(?:${otherNames.join("|")})\\]|(?:${otherNames.join("|")}))\\s*:`, "i");
    const match = text.search(cutRe);
    if (match > 15) {
      text = text.slice(0, match).trim();
    }
  }
  return text;
}

export class UnifiedAIEngine {
  constructor(options = {}) {
    this.backendAvailable = Boolean(options.backendAvailable);
    this.webllmEngine = null;
    this.loadedWebllmModel = null;
    this.webllmLoadingPromise = null;
  }

  setBackendAvailable(available) {
    this.backendAvailable = Boolean(available);
  }

  async ensureWebLLM(modelId, onProgress) {
    if (this.webllmEngine && this.loadedWebllmModel === modelId) {
      return this.webllmEngine;
    }
    if (this.webllmLoadingPromise) {
      return this.webllmLoadingPromise;
    }

    this.webllmLoadingPromise = (async () => {
      const gpu = await detectWebGPUSupport();
      if (!gpu.supported) {
        throw new Error(`WebGPU is not supported on this device (${gpu.reason}). Switch to Fast Cloud API (Batched).`);
      }

      onProgress?.({ progress: 0.02, text: "Loading pinned WebLLM runtime..." });
      const webllm = await import(/* @vite-ignore */ WEBLLM_CDN);

      if (this.webllmEngine && typeof this.webllmEngine.unload === "function") {
        await this.webllmEngine.unload().catch(() => {});
      }

      let targetId = modelId;
      if (!gpu.hasF16 && targetId.includes("-q4f16_1-MLC")) {
        targetId = targetId.replace("-q4f16_1-MLC", "-q4f32_1-MLC");
      }
      const tryIds = [targetId];
      if (targetId.includes("-q4f16_1-MLC")) {
        tryIds.push(targetId.replace("-q4f16_1-MLC", "-q4f32_1-MLC"));
      }

      let lastErr = null;
      for (const candId of tryIds) {
        try {
          this.webllmEngine = await webllm.CreateMLCEngine(candId, {
            initProgressCallback: (report) => {
              onProgress?.({
                progress: typeof report?.progress === "number" ? report.progress : 0,
                text: report?.text || "Downloading model weights...",
              });
            },
          });
          this.loadedWebllmModel = modelId;
          return this.webllmEngine;
        } catch (err) {
          lastErr = err;
          const msg = String(err?.message || err);
          if (msg.includes("ShaderModule") || msg.includes("GPUPipelineError") || msg.includes("shader")) {
            continue;
          }
          throw err;
        }
      }
      const wrapped = new Error(`WebGPU shader error on this device (${lastErr?.message || "Invalid ShaderModule"}).`);
      wrapped.isWebGpuShaderError = true;
      throw wrapped;
    })();

    try {
      return await this.webllmLoadingPromise;
    } finally {
      this.webllmLoadingPromise = null;
    }
  }

  async testConnection({ provider = "gemini", apiKey = "", model = "", endpointUrl = "" }) {
    if (this.backendAvailable) {
      const res = await fetch("/api/test-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, apiKey, model, endpointUrl }),
      });
      const data = await safeJson(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }
    if (provider === "anthropic") {
      return this.callAnthropic({
        apiKey,
        model: model || ANTHROPIC_DEFAULT_MODEL,
        messages: [{ role: "user", content: "Reply OK" }],
        maxTokens: 256,
      });
    }
    if (provider !== "gemini") {
      return this.callOpenAICompat({
        apiKey,
        endpointUrl,
        model: model || GROQ_MODELS[0].id,
        messages: [{ role: "user", content: "Reply OK" }],
        maxTokens: 256,
      });
    }
    return this.callGemini({
      apiKey,
      model: model || "gemini-2.5-flash-lite",
      contents: [{ role: "user", parts: [{ text: "Reply OK" }] }],
    });
  }

  async callAnthropic({
    apiKey,
    model,
    messages,
    systemInstruction,
    temperature = 0.7,
    maxTokens = 2048,
    webSearchEnabled = false,
  }) {
    const key = (apiKey || "").trim();
    if (!key) throw new Error("Please enter your Anthropic API key.");

    const payload = {
      model,
      messages,
      max_tokens: Math.max(1, Number(maxTokens) || 2048),
      temperature,
    };
    if (systemInstruction) {
      payload.system = webSearchEnabled
        ? `${systemInstruction}\n\nUse web search when current or changing facts are relevant, and cite the sources in the answer.`
        : systemInstruction;
    }
    if (webSearchEnabled) {
      payload.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }];
    }

    const startedAt = performance.now();
    const isDirect = !this.backendAvailable;
    const res = await fetch(isDirect ? "https://api.anthropic.com/v1/messages" : "/api/anthropic", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        ...(isDirect ? { "anthropic-dangerous-direct-browser-access": "true" } : {}),
      },
      body: JSON.stringify(isDirect ? payload : { ...payload, apiKey: key, webSearchEnabled }),
    });
    const data = await safeJson(res);
    if (!res.ok) {
      throw new Error(data.error?.message || data.error || `HTTP ${res.status}`);
    }

    const content = data.content || [];
    const text = isDirect
      ? content.filter((block) => block.type === "text").map((block) => block.text).join("").trim()
      : String(data.text || "").trim();
    if (!text) throw new Error("Anthropic returned an empty response.");
    const citations = isDirect
      ? content.flatMap((block) => block.citations || [])
      : data.groundingSources || [];
    return {
      text,
      model: data.model || model,
      latencyMs: Math.round(performance.now() - startedAt),
      groundingSources: getUrlCitationSources(citations),
    };
  }

  async callGemini({
    apiKey,
    model,
    contents,
    systemInstruction,
    temperature = 0.95,
    maxOutputTokens = 4096,
    responseMimeType = null,
    useGoogleSearch = false,
  }) {
    const payload = {
      apiKey: (apiKey || "").trim(),
      model,
      contents,
      systemInstruction,
      temperature,
      maxOutputTokens: Math.max(maxOutputTokens, 4096),
      responseMimeType,
      useGoogleSearch: Boolean(useGoogleSearch),
    };

    if (this.backendAvailable) {
      const res = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.retryAfterSec = data.retryAfterSec || null;
        throw err;
      }
      return data;
    }

    // Direct browser mode (static hosting)
    const key = payload.apiKey;
    if (!key) {
      throw new Error("No Gemini API key configured. Open API settings to add yours.");
    }
    const requested = (model || "gemini-2.5-flash-lite").replace(/^models\//, "");
    let candidates = [requested, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== requested)];
    if (responseMimeType === "application/json") {
      candidates = candidates.filter((m) => !m.startsWith("gemma"));
    }

    const reqBody = {
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: payload.maxOutputTokens,
      },
    };
    if (systemInstruction) reqBody.systemInstruction = { parts: [{ text: systemInstruction }] };
    if (responseMimeType) reqBody.generationConfig.responseMimeType = responseMimeType;
    if (payload.useGoogleSearch) {
      reqBody.tools = [{ google_search: {} }];
      reqBody.systemInstruction = {
        parts: [{
          text: `${systemInstruction || ""} Use Google Search when current or changing factual information would materially improve the answer; do not search for self-contained or subjective requests.`.trim(),
        }],
      };
    }

    let primaryErrMsg = "";
    let primaryStatus = 429;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const t0 = performance.now();
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cand)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(reqBody),
      });
      const data = await safeJson(res);
      if (res.ok) {
        const parts = data.candidates?.[0]?.content?.parts || [];
        let txt = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
        if (!txt) txt = parts.filter((p) => p.text).map((p) => p.text).join("").trim();
        if (!txt) {
          if (i === 0) primaryErrMsg = `Model ${cand} returned an empty response.`;
          continue;
        }
        const groundingSources = getGroundingSources(data);
        return {
          text: txt,
          model: cand,
          latencyMs: Math.round(performance.now() - t0),
          ...(groundingSources.length ? { groundingSources } : {}),
        };
      }
      const errMsg = data.error?.message || data.error || `HTTP ${res.status}`;
      if (i === 0) {
        primaryErrMsg = errMsg;
        primaryStatus = res.status;
      }
      if (res.status === 429 || res.status === 503) continue;
      if (i === 0) throw new Error(errMsg);
    }

    const err = new Error(primaryErrMsg || "All candidate Gemini models are rate-limited or busy.");
    err.status = primaryStatus;
    err.retryAfterSec = 60;
    throw err;
  }

  async callOpenAICompat({
    apiKey,
    endpointUrl,
    model,
    messages,
    temperature = 0.9,
    maxTokens = 2048,
    jsonMode = false,
    provider = "compatible",
    webSearchEnabled = false,
  }) {
    const key = (apiKey || "").trim();
    if (!key) {
      throw new Error("Please enter the selected provider API key.");
    }
    const url = (endpointUrl || GROQ_DEFAULT_URL).trim();
    if (webSearchEnabled && provider === "groq" && !GROQ_WEB_SEARCH_MODELS.has(model)) {
      throw new Error("Groq web search requires openai/gpt-oss-20b, openai/gpt-oss-120b, or openai/gpt-oss-safeguard-20b.");
    }
    const requestMessages = addWebSearchInstruction(messages, webSearchEnabled);

    if (this.backendAvailable) {
      const res = await fetch("/api/openai-compat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: key,
          endpointUrl: url,
          model,
          messages: requestMessages,
          temperature,
          maxTokens,
          jsonMode,
          provider,
          webSearchEnabled,
        }),
      });
      const data = await safeJson(res);
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.retryAfterSec = data.retryAfterSec || null;
        throw err;
      }
      return data;
    }

    const useOpenAIResponses = provider === "openai" && webSearchEnabled;
    const requestUrl = useOpenAIResponses ? "https://api.openai.com/v1/responses" : url;
    let body;
    if (useOpenAIResponses) {
      body = {
        model,
        input: requestMessages.map((message) => ({
          role: message.role === "system" ? "developer" : message.role,
          content: message.content,
        })),
        tools: [{ type: "web_search", search_context_size: "low" }],
        max_output_tokens: maxTokens,
        temperature,
      };
      if (jsonMode) body.text = { format: { type: "json_object" } };
    } else {
      body = { model, messages: requestMessages, temperature, max_tokens: maxTokens };
      if (webSearchEnabled && provider === "openrouter") {
        body.tools = [{
          type: "openrouter:web_search",
          parameters: { max_uses: 2, max_total_results: 6, search_context_size: "low" },
        }];
      }
      if (webSearchEnabled && provider === "groq") {
        body.tools = [{ type: "browser_search" }];
        body.tool_choice = "required";
        body.max_completion_tokens = maxTokens;
        delete body.max_tokens;
      }
      if (jsonMode && !(webSearchEnabled && provider === "groq")) {
        body.response_format = { type: "json_object" };
      }
    }

    const t0 = performance.now();
    const res = await fetch(requestUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    const data = await safeJson(res);
    if (!res.ok) {
      const err = new Error(data.error?.message || data.error || `HTTP ${res.status}`);
      err.status = res.status;
      if (res.status === 429) err.retryAfterSec = 30;
      throw err;
    }
    if (useOpenAIResponses) {
      const content = (data.output || [])
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content || []);
      const text = content.filter((part) => part.type === "output_text").map((part) => part.text || "").join("").trim();
      if (!text) throw new Error("OpenAI returned an empty response.");
      const groundingSources = getUrlCitationSources(content.flatMap((part) => part.annotations || []));
      return { text, model: data.model || model, latencyMs: Math.round(performance.now() - t0), groundingSources };
    }
    const choice = data.choices?.[0] || {};
    const choiceError = data?.error?.message || choice?.error?.message;
    if (choiceError) throw new Error(String(choiceError));
    const message = choice.message || {};
    const text = Array.isArray(message.content)
      ? message.content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("").trim()
      : String(message.content || "").trim();
    if (!text) {
      if (message.refusal) throw new Error(`Model refused request: ${message.refusal}`);
      if (choice.finish_reason === "length") throw new Error("Model reached max_tokens before producing output.");
      throw new Error("Provider returned an empty response.");
    }
    const groundingSources = getUrlCitationSources(message.annotations || message.citations || data.citations);
    return { text, model, latencyMs: Math.round(performance.now() - t0), groundingSources };
  }

  async generateSingleTurn({
    voice,
    allVoices = [],
    systemInstruction,
    contents,
    webllmModel,
    onWebllmProgress,
  }) {
    const engine = await this.ensureWebLLM(webllmModel, onWebllmProgress);
    const chatMessages = [{ role: "system", content: systemInstruction }];
    for (const turn of contents) {
      const text = (turn.parts || []).map((p) => p.text || "").join("");
      chatMessages.push({ role: turn.role === "model" ? "assistant" : "user", content: text });
    }
    const stopWords = allVoices
      .filter((v) => v.name && v.name !== voice.name)
      .flatMap((v) => [`\n${v.name}:`, `\n[${v.name}]:`])
      .slice(0, 6);

    const t0 = performance.now();
    const reply = await engine.chat.completions.create({
      messages: chatMessages,
      temperature: 0.72,
      repetition_penalty: 1.12,
      max_tokens: 240,
      stop: stopWords.length ? stopWords : undefined,
    });
    const rawText = (reply.choices?.[0]?.message?.content || "").trim();
    const text = cleanSingleVoiceOutput(rawText, voice.name, allVoices);
    if (!text) throw new Error("WebLLM returned an empty response.");
    return { text, model: `WebLLM (${webllmModel.split("-q4")[0]})`, latencyMs: Math.round(performance.now() - t0) };
  }

  async generateBatchedRound({
    voices,
    triggerThought,
    simulationFrame = "",
    humanIllusion = false,
    historyMessages,
    roundSize = 4,
    aiLang = "en",
    lengthRule = "",
    orderMode = "dynamic",
    apiConfig,
    maxOutputTokens = 4096,
  }) {
    const transcriptLines = historyMessages.map((m) =>
      m.kind === "twist" ? `[SUDDEN EVENT / PLOT TWIST]: ${m.text}` : `[#${m.turn} ${m.voiceName}]: ${m.text}`
    );

    const langDirective =
      aiLang === "ar"
        ? "Speak ONLY in warm, natural, friendly everyday Arabic (أسلوب عربي يومي قريب وسلس ومريح بدون تكلف أو فصحى أكاديمية جامدة) for all 'message' fields."
        : "Speak exclusively in natural conversational English for all 'message' fields.";

    const orderDirective =
      orderMode === "round_robin"
        ? `Follow strict order: ${voices.map((v) => v.name).join(" -> ")}.`
        : "Order speakers dynamically like a real conversation—reacting directly to the previous speaker, never having the same speaker twice in a row.";

    const personaList = voices.map((v) => `- "${v.name}" (${v.archName}): ${v.desc}`).join("\n");
    const illusionNote = humanIllusion
      ? "None of the participants know they are AI. They genuinely believe they are real people/voices talking to other real humans—never break character or mention AI."
      : "Each participant stays deeply in their assigned perspective, debating constructively and sharply without robotic filler.";

    const prompt = [
      `Simulate the next ${roundSize} consecutive turns of this discussion.`,
      simulationFrame ? `SETTING: ${simulationFrame}` : "",
      `TOPIC / STARTING PROMPT: "${triggerThought}"`,
      `PARTICIPANTS (${voices.length}):\n${personaList}`,
      transcriptLines.length > 0 ? `CONVERSATION SO FAR:\n${transcriptLines.join("\n")}` : "CONVERSATION SO FAR: (Opening round—start immediately!)",
      `RULES:`,
      `1. ${illusionNote}`,
      `2. ${langDirective}`,
      `3. ${orderDirective}`,
      `4. ${lengthRule || "Keep each message natural and punchy in plain prose (no bullet lists)."}`,
      `5. Every turn must directly react to what was just said or any [SUDDEN EVENT / PLOT TWIST].`,
      `\nReturn ONLY a valid JSON array of exactly ${roundSize} objects with this exact schema:\n[{"speaker": "Exact Participant Name", "role": "Role", "message": "What this participant says"}]`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let rawText = "";
    let usedModel = "";
    let latencyMs = 0;
    let groundingSources = [];

    if (apiConfig.cloudProvider === "anthropic") {
      const res = await this.callAnthropic({
        apiKey: apiConfig.apiKey,
        model: apiConfig.model,
        messages: [{ role: "user", content: prompt }],
        systemInstruction: "You simulate multi-perspective human discussions. Return ONLY strictly valid JSON.",
        temperature: 0.9,
        maxTokens: maxOutputTokens,
        webSearchEnabled: apiConfig.webSearchEnabled,
      });
      rawText = res.text;
      usedModel = res.model;
      latencyMs = res.latencyMs;
      groundingSources = res.groundingSources || [];
    } else if (apiConfig.cloudProvider !== "gemini") {
      const groqPrompt =
        prompt + `\n\nWrap the array in a JSON object like {"turns": [...]} or return a raw JSON array.`;
      const res = await this.callOpenAICompat({
        apiKey: apiConfig.apiKey,
        endpointUrl: apiConfig.endpointUrl,
        model: apiConfig.model,
        messages: [
          { role: "system", content: "You simulate multi-perspective human discussions and output strictly valid JSON." },
          { role: "user", content: groqPrompt },
        ],
        temperature: 0.9,
        maxTokens: 4096,
        jsonMode: true,
        provider: apiConfig.cloudProvider,
        webSearchEnabled: apiConfig.webSearchEnabled,
      });
      rawText = res.text;
      usedModel = res.model;
      latencyMs = res.latencyMs;
      groundingSources = res.groundingSources || [];
    } else {
      const res = await this.callGemini({
        apiKey: apiConfig.apiKey,
        model: apiConfig.model || "gemini-2.5-flash-lite",
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        systemInstruction: "You simulate multi-perspective human discussions. Return ONLY strictly valid JSON.",
        temperature: 0.95,
        maxOutputTokens,
        responseMimeType: "application/json",
        useGoogleSearch: apiConfig.webSearchEnabled,
      });
      rawText = res.text;
      usedModel = res.model;
      latencyMs = res.latencyMs;
      groundingSources = res.groundingSources || [];
    }

    const parsed = safeParseJson(rawText, true);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("Batched API returned an empty round.");
    }

    return parsed
      .slice(0, roundSize)
      .map((item, idx) => {
        const speakerRaw = String(item?.speaker || "").trim();
        const matchedVoice =
          voices.find((v) => v.name.toLowerCase() === speakerRaw.toLowerCase()) ||
          voices.find((v) => speakerRaw.toLowerCase().includes(v.name.toLowerCase())) ||
          voices[idx % voices.length];

        return {
          voiceIdx: matchedVoice.idx,
          voiceName: matchedVoice.name,
          archName: matchedVoice.archName,
          message: String(item?.message || item?.text || "").trim(),
          model: `${usedModel} [${roundSize}x batch]`,
          latencyMs: idx === 0 ? latencyMs : 0,
          ...(idx === 0 && groundingSources.length ? { groundingSources } : {}),
        };
      })
      .filter((entry) => entry.message.length > 0);
  }

  async synthesizeVerdict({ mode, prompt, apiConfig, webllmModel, onWebllmProgress }) {
    const runOnce = async (userPrompt, temp = 0.35) => {
      if (mode === "browser-webllm") {
        const engine = await this.ensureWebLLM(webllmModel, onWebllmProgress);
        const reply = await engine.chat.completions.create({
          messages: [
            { role: "system", content: "Output ONLY a raw JSON object starting with { and ending with }. No markdown, no explanations." },
            { role: "user", content: userPrompt },
          ],
          temperature: temp,
          max_tokens: 1600,
        });
        return { text: reply.choices?.[0]?.message?.content || "", groundingSources: [] };
      }

      if (apiConfig.cloudProvider === "anthropic") {
        const res = await this.callAnthropic({
          apiKey: apiConfig.apiKey,
          model: apiConfig.model,
          messages: [{ role: "user", content: userPrompt }],
          systemInstruction: "You are a sharp decision strategist and analyst. Output strictly valid JSON only.",
          temperature: temp,
          maxTokens: 2400,
          webSearchEnabled: apiConfig.webSearchEnabled,
        });
        return { text: res.text, groundingSources: res.groundingSources || [] };
      }

      if (apiConfig.cloudProvider !== "gemini") {
        const res = await this.callOpenAICompat({
          apiKey: apiConfig.apiKey,
          endpointUrl: apiConfig.endpointUrl,
          model: apiConfig.model,
          messages: [
            { role: "system", content: "You are a sharp decision strategist and analyst. Output strictly valid JSON only." },
            { role: "user", content: userPrompt },
          ],
          temperature: temp,
          maxTokens: 4096,
          jsonMode: true,
          provider: apiConfig.cloudProvider,
          webSearchEnabled: apiConfig.webSearchEnabled,
        });
        return { text: res.text, groundingSources: res.groundingSources || [] };
      }

      const res = await this.callGemini({
        apiKey: apiConfig.apiKey,
        model: apiConfig.model || "gemini-2.5-flash-lite",
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        systemInstruction: "You are a sharp decision strategist and analyst. Output valid JSON only.",
        temperature: temp,
        maxOutputTokens: 8192,
        responseMimeType: "application/json",
        useGoogleSearch: apiConfig.webSearchEnabled,
      });
      return { text: res.text, groundingSources: res.groundingSources || [] };
    };

    const first = await runOnce(prompt, 0.35);
    try {
      const parsed = safeParseJson(first.text, false);
      if (first.groundingSources.length) parsed.groundingSources = first.groundingSources;
      return parsed;
    } catch {
      try {
        const fixPrompt = `Convert this analysis into strictly valid JSON only matching the requested schema. Start immediately with { and end with }:\n\n${first.text.slice(0, 2000)}\n\nOriginal request:\n${prompt.slice(0, 1200)}`;
        const retry = await runOnce(fixPrompt, 0.15);
        const parsed = safeParseJson(retry.text, false);
        const groundingSources = [...first.groundingSources, ...retry.groundingSources];
        if (groundingSources.length) parsed.groundingSources = groundingSources;
        return parsed;
      } catch {
        const fallback = buildTextFallbackObject(first.text);
        if (first.groundingSources.length) fallback.groundingSources = first.groundingSources;
        return fallback;
      }
    }
  }

  async askFollowUp({ mode, systemInstruction, prompt, apiConfig, webllmModel, onWebllmProgress }) {
    if (mode === "browser-webllm") {
      const engine = await this.ensureWebLLM(webllmModel, onWebllmProgress);
      const reply = await engine.chat.completions.create({
        messages: [
          { role: "system", content: systemInstruction },
          { role: "user", content: prompt },
        ],
        temperature: 0.7,
        repetition_penalty: 1.1,
        max_tokens: 350,
      });
      return {
        text: (reply.choices?.[0]?.message?.content || "").trim(),
        model: `WebLLM (${webllmModel.split("-q4")[0]})`,
      };
    }

    if (apiConfig.cloudProvider === "anthropic") {
      return this.callAnthropic({
        apiKey: apiConfig.apiKey,
        model: apiConfig.model,
        messages: [{ role: "user", content: prompt }],
        systemInstruction,
        temperature: 0.8,
        maxTokens: 1024,
        webSearchEnabled: apiConfig.webSearchEnabled,
      });
    }

    if (apiConfig.cloudProvider !== "gemini") {
      return this.callOpenAICompat({
        apiKey: apiConfig.apiKey,
        endpointUrl: apiConfig.endpointUrl,
        model: apiConfig.model,
        messages: [
          { role: "system", content: systemInstruction },
          { role: "user", content: prompt },
        ],
        temperature: 0.8,
        maxTokens: 1024,
        provider: apiConfig.cloudProvider,
        webSearchEnabled: apiConfig.webSearchEnabled,
      });
    }

    return this.callGemini({
      apiKey: apiConfig.apiKey,
      model: apiConfig.model || "gemini-2.5-flash-lite",
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      systemInstruction,
      temperature: 0.85,
      maxOutputTokens: 4096,
      useGoogleSearch: apiConfig.webSearchEnabled,
    });
  }
}
