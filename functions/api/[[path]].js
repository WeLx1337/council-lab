/**
 * Cloudflare Pages Functions Edge API for Council Lab
 * Mirrors the Python backend routes (/api/*) with:
 *   - Provider API proxies and scoped saved-run support
 *   - Gemini 2.5 model fallback chain + SSRF-protected OpenAI-compatible proxy
 *   - Token-scoped D1 run history sync (graceful localStorage fallback when D1 is unbound)
 */

const CURATED_MODELS = [
  { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite (Fast & Cost-Efficient)" },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash (High Reasoning)" },
];

const FALLBACK_MODELS = CURATED_MODELS.map((m) => m.id);

const DEFAULT_ALLOWED_HOSTS = new Set([
  "api.groq.com",
  "api.openai.com",
  "openrouter.ai",
  "api.together.xyz",
]);

const ALLOWED_METRICS = new Set([
  "debates_started",
  "briefs_generated",
  "share_links_copied",
  "png_cards_exported",
  "sample_watched",
  "arena_run",
]);

const TRIAL_COOKIE_NAME = "cl_trial_token";

// Per-isolate rate limit & CGNAT IP session guard (augments D1 when bound)
const ipRateBuckets = new Map();
const memIpTrialCounts = new Map();

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function formatUpstreamError(status, rawTxt, data) {
  const apiMsg = data?.error?.message || (typeof data?.error === "string" ? data.error : "");
  if (apiMsg) return apiMsg;
  const trimmed = String(rawTxt || "").trim();
  if (/^<!doctype\s+html|^<html/i.test(trimmed)) {
    const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "HTML error page";
    return `Upstream provider returned HTTP ${status} (${title}).`;
  }
  return `HTTP ${status}: ${trimmed.slice(0, 220) || "Empty error response"}`;
}

function extractChatMessageText(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("")
      .trim();
  }
  return "";
}

function checkRateLimit(ip, limitPerMin, bucket = "default") {
  const now = Date.now();
  const key = `${bucket}:${ip}`;
  const cutoff = now - 60_000;
  const timestamps = (ipRateBuckets.get(key) || []).filter((t) => t > cutoff);
  if (timestamps.length >= limitPerMin) {
    const retrySec = Math.max(1, Math.ceil((60_000 - (now - timestamps[0])) / 1000));
    ipRateBuckets.set(key, timestamps);
    return retrySec;
  }
  timestamps.push(now);
  ipRateBuckets.set(key, timestamps);
  if (ipRateBuckets.size > 2000) {
    for (const [k, arr] of ipRateBuckets.entries()) {
      if (!arr.length || arr[arr.length - 1] <= cutoff) ipRateBuckets.delete(k);
    }
  }
  return null;
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim();
  }
  return "";
}

function getClientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
    "0.0.0.0"
  );
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function toBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  let b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function getHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function getSigningSecret(env) {
  return env.TRIAL_IP_SALT || env.ADMIN_SECRET || env.OWNER_PAID_GEMINI_KEY || env.GEMINI_API_KEY || "council-lab-edge-salt";
}

async function signStatelessTrial(stateObj, env) {
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(stateObj)));
  const key = await getHmacKey(getSigningSecret(env));
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  return `st_${payloadB64}.${toBase64Url(new Uint8Array(sigBuf))}`;
}

async function verifyStatelessTrial(token, env) {
  if (!token || !token.startsWith("st_")) return null;
  const raw = token.slice(3);
  const dot = raw.indexOf(".");
  if (dot === -1) return null;
  const payloadB64 = raw.slice(0, dot);
  const sigB64 = raw.slice(dot + 1);
  try {
    const key = await getHmacKey(getSigningSecret(env));
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(sigB64),
      new TextEncoder().encode(payloadB64)
    );
    if (!valid) return null;
    const obj = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
    if (!obj || typeof obj.used !== "number" || typeof obj.calls !== "number") return null;
    return obj;
  } catch {
    return null;
  }
}

function buildTrialCookie(token, isHttps = true) {
  const secure = isHttps ? "; Secure" : "";
  return `${TRIAL_COOKIE_NAME}=${token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${secure}`;
}

function getTrialConfig(env) {
  const ownerKey = (env.OWNER_PAID_GEMINI_KEY || env.GEMINI_API_KEY || "").trim();
  const sessionsTotal = Math.max(1, parseInt(env.GUEST_TRIAL_SESSIONS || "2", 10) || 2);
  const callsPerSession = Math.max(2, parseInt(env.GUEST_TRIAL_CALLS_PER_SESSION || "10", 10) || 10);
  const maxIpSessions = Math.max(2, parseInt(env.TRIAL_MAX_IP_SESSIONS || "15", 10) || 15);
  return {
    ownerKey,
    enabled: false,
    sessionsTotal,
    callsPerSession,
    maxIpSessions,
  };
}

async function getTrialStatus(token, ipHash, env, cfg) {
  if (!cfg.enabled) {
    return {
      trialToken: "",
      sessionsTotal: 0,
      sessionsUsed: 0,
      sessionsRemaining: 0,
      activeCallsRemaining: 0,
    };
  }

  if (env.DB) {
    try {
      const cutoff = Math.floor(Date.now() / 1000) - 86400;
      const ipRow = await env.DB.prepare(
        "SELECT COALESCE(SUM(sessions_used), 0) AS used FROM guest_trials WHERE ip_hash = ? AND created_at >= ?"
      )
        .bind(ipHash, cutoff)
        .first();
      const ipUsed = Number(ipRow?.used || 0);
      const ipRem = Math.max(0, cfg.maxIpSessions - ipUsed);

      if (token && token.startsWith("trl_")) {
        const row = await env.DB.prepare("SELECT * FROM guest_trials WHERE trial_token = ?").bind(token).first();
        if (row) {
          const total = Number(row.sessions_total || cfg.sessionsTotal);
          const used = Number(row.sessions_used || 0);
          return {
            trialToken: row.trial_token,
            sessionsTotal: total,
            sessionsUsed: used,
            sessionsRemaining: Math.min(Math.max(0, total - used), ipRem),
            activeCallsRemaining: Math.max(0, Number(row.active_calls_remaining || 0)),
          };
        }
      }
      const rem = Math.min(cfg.sessionsTotal, ipRem);
      return {
        trialToken: "",
        sessionsTotal: cfg.sessionsTotal,
        sessionsUsed: Math.max(0, cfg.sessionsTotal - rem),
        sessionsRemaining: rem,
        activeCallsRemaining: 0,
      };
    } catch {
      // Fall through to stateless HMAC mode if D1 tables aren't initialized yet
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ipEntry = memIpTrialCounts.get(ipHash);
  const ipUsed = ipEntry && ipEntry.exp > nowSec ? ipEntry.used : 0;
  const ipRem = Math.max(0, cfg.maxIpSessions - ipUsed);

  const st = await verifyStatelessTrial(token, env);
  if (st) {
    const total = st.total || cfg.sessionsTotal;
    return {
      trialToken: token,
      sessionsTotal: total,
      sessionsUsed: st.used,
      sessionsRemaining: Math.min(Math.max(0, total - st.used), ipRem),
      activeCallsRemaining: Math.max(0, st.calls),
    };
  }

  const rem = Math.min(cfg.sessionsTotal, ipRem);
  return {
    trialToken: "",
    sessionsTotal: cfg.sessionsTotal,
    sessionsUsed: Math.max(0, cfg.sessionsTotal - rem),
    sessionsRemaining: rem,
    activeCallsRemaining: 0,
  };
}

async function startTrialSession(token, ipHash, env, cfg) {
  const nowSec = Math.floor(Date.now() / 1000);

  if (env.DB) {
    try {
      const cutoff = nowSec - 86400;
      const ipRow = await env.DB.prepare(
        "SELECT COALESCE(SUM(sessions_used), 0) AS used FROM guest_trials WHERE ip_hash = ? AND created_at >= ?"
      )
        .bind(ipHash, cutoff)
        .first();
      const ipUsed = Number(ipRow?.used || 0);
      if (ipUsed >= cfg.maxIpSessions) {
        const status = await getTrialStatus(token, ipHash, env, cfg);
        return { ok: false, reason: "limit_reached", trial: { ...status, sessionsRemaining: 0 } };
      }

      if (token && token.startsWith("trl_")) {
        const row = await env.DB.prepare("SELECT * FROM guest_trials WHERE trial_token = ?").bind(token).first();
        if (row) {
          if (Number(row.sessions_used) >= Number(row.sessions_total)) {
            return {
              ok: false,
              reason: "limit_reached",
              trial: {
                trialToken: row.trial_token,
                sessionsTotal: Number(row.sessions_total),
                sessionsUsed: Number(row.sessions_used),
                sessionsRemaining: 0,
                activeCallsRemaining: Math.max(0, Number(row.active_calls_remaining || 0)),
              },
            };
          }
          await env.DB.prepare(
            "UPDATE guest_trials SET sessions_used = sessions_used + 1, active_calls_remaining = ?, updated_at = ? WHERE trial_token = ? AND sessions_used < sessions_total"
          )
            .bind(cfg.callsPerSession, nowSec, token)
            .run();
          const updated = await getTrialStatus(token, ipHash, env, cfg);
          return { ok: true, trial: updated };
        }
      }

      const randBytes = crypto.getRandomValues(new Uint8Array(16));
      const newTok = `trl_${toBase64Url(randBytes)}`;
      await env.DB.prepare(
        "INSERT INTO guest_trials (trial_token, ip_hash, sessions_total, sessions_used, active_calls_remaining, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)"
      )
        .bind(newTok, ipHash, cfg.sessionsTotal, cfg.callsPerSession, nowSec, nowSec)
        .run();
      const created = await getTrialStatus(newTok, ipHash, env, cfg);
      return { ok: true, trial: created };
    } catch {
      // Fall through to stateless HMAC mode
    }
  }

  const ipEntry = memIpTrialCounts.get(ipHash);
  const ipUsed = ipEntry && ipEntry.exp > nowSec ? ipEntry.used : 0;
  if (ipUsed >= cfg.maxIpSessions) {
    return {
      ok: false,
      reason: "limit_reached",
      trial: {
        trialToken: token || "",
        sessionsTotal: cfg.sessionsTotal,
        sessionsUsed: cfg.sessionsTotal,
        sessionsRemaining: 0,
        activeCallsRemaining: 0,
      },
    };
  }

  const st = (await verifyStatelessTrial(token, env)) || {
    id: toBase64Url(crypto.getRandomValues(new Uint8Array(10))),
    total: cfg.sessionsTotal,
    used: 0,
    calls: 0,
  };

  if (st.used >= (st.total || cfg.sessionsTotal)) {
    return {
      ok: false,
      reason: "limit_reached",
      trial: {
        trialToken: token,
        sessionsTotal: st.total || cfg.sessionsTotal,
        sessionsUsed: st.used,
        sessionsRemaining: 0,
        activeCallsRemaining: Math.max(0, st.calls),
      },
    };
  }

  const nextState = {
    ...st,
    total: st.total || cfg.sessionsTotal,
    used: st.used + 1,
    calls: cfg.callsPerSession,
  };
  memIpTrialCounts.set(ipHash, { used: ipUsed + 1, exp: nowSec + 86400 });
  const signedTok = await signStatelessTrial(nextState, env);
  return {
    ok: true,
    trial: {
      trialToken: signedTok,
      sessionsTotal: nextState.total,
      sessionsUsed: nextState.used,
      sessionsRemaining: Math.max(0, nextState.total - nextState.used),
      activeCallsRemaining: nextState.calls,
    },
  };
}

async function consumeTrialCall(token, env, cfg) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (env.DB && token.startsWith("trl_")) {
    try {
      const row = await env.DB.prepare("SELECT * FROM guest_trials WHERE trial_token = ?").bind(token).first();
      if (!row) return { ok: false, status: 401, error: "Invalid or expired session token." };
      if (Number(row.active_calls_remaining || 0) <= 0) {
        return {
          ok: false,
          status: 402,
          error: "No shared API trial is available. Add your own provider API key.",
        };
      }
      await env.DB.prepare(
        "UPDATE guest_trials SET active_calls_remaining = active_calls_remaining - 1, updated_at = ? WHERE trial_token = ? AND active_calls_remaining > 0"
      )
        .bind(nowSec, token)
        .run();
      const updated = await env.DB.prepare("SELECT * FROM guest_trials WHERE trial_token = ?").bind(token).first();
      return {
        ok: true,
        refund: async () => {
          await env.DB.prepare(
            "UPDATE guest_trials SET active_calls_remaining = active_calls_remaining + 1, updated_at = ? WHERE trial_token = ?"
          )
            .bind(nowSec, token)
            .run()
            .catch(() => {});
        },
        trial: {
          trialToken: updated.trial_token,
          sessionsTotal: Number(updated.sessions_total),
          sessionsUsed: Number(updated.sessions_used),
          sessionsRemaining: Math.max(0, Number(updated.sessions_total) - Number(updated.sessions_used)),
          activeCallsRemaining: Math.max(0, Number(updated.active_calls_remaining || 0)),
        },
      };
    } catch {
      // Fall through to stateless verification
    }
  }

  const st = await verifyStatelessTrial(token, env);
  if (!st) return { ok: false, status: 401, error: "Invalid or expired session token." };
  if (st.calls <= 0) {
    return {
      ok: false,
      status: 402,
      error: "No shared API trial is available. Add your own provider API key.",
    };
  }
  const nextState = { ...st, calls: st.calls - 1 };
  const nextTok = await signStatelessTrial(nextState, env);
  return {
    ok: true,
    nextCookieToken: nextTok,
    refund: async () => {},
    trial: {
      trialToken: nextTok,
      sessionsTotal: nextState.total || cfg.sessionsTotal,
      sessionsUsed: nextState.used,
      sessionsRemaining: Math.max(0, (nextState.total || cfg.sessionsTotal) - nextState.used),
      activeCallsRemaining: nextState.calls,
    },
  };
}

function validateOpenAiUrl(rawUrl, env) {
  let parsed;
  try {
    parsed = new URL((rawUrl || "https://api.groq.com/openai/v1/chat/completions").trim());
  } catch {
    throw new Error("Invalid endpoint URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Endpoint URL must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Credentials in endpoint URL are not permitted.");
  }
  const allowedSet = env.ALLOWED_OPENAI_HOSTS
    ? new Set(
        String(env.ALLOWED_OPENAI_HOSTS)
          .split(",")
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      )
    : DEFAULT_ALLOWED_HOSTS;
  if (!allowedSet.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host '${parsed.hostname}' is not in ALLOWED_OPENAI_HOSTS.`);
  }
  return parsed.toString();
}

async function callGeminiEdge({
  apiKey,
  model,
  contents,
  systemInstruction,
  temperature = 0.95,
  maxOutputTokens = 4096,
  responseMimeType = null,
  useGoogleSearch = false,
}) {
  const cleanModel = String(model || "gemini-2.5-flash-lite").trim().replace(/^models\//, "");
  let candidates = [cleanModel, ...FALLBACK_MODELS.filter((m) => m !== cleanModel)];
  if (responseMimeType === "application/json") {
    candidates = candidates.filter((m) => !m.startsWith("gemma"));
  }

  const payload = {
    contents: contents || [],
    generationConfig: {
      temperature: Number(temperature ?? 0.95),
      maxOutputTokens: Math.max(Number(maxOutputTokens || 4096), 4096),
    },
  };
  if (systemInstruction) {
    const instruction = String(systemInstruction) + (useGoogleSearch
      ? " Use Google Search when current or changing factual information would materially improve the answer; do not search for self-contained or subjective requests."
      : "");
    payload.systemInstruction = { parts: [{ text: instruction }] };
  }
  if (responseMimeType) {
    payload.generationConfig.responseMimeType = responseMimeType;
  }
  if (useGoogleSearch) payload.tools = [{ google_search: {} }];

  let lastStatus = 502;
  let lastErr = "Upstream Gemini call failed.";
  let retryAfterSec = null;
  let primaryStatus = null;
  let primaryErr = "";
  let primaryRetryAfterSec = null;

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cand)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(payload),
        }
      );
    } catch (err) {
      lastStatus = 502;
      lastErr = `Network error calling Gemini (${cand}): ${err?.message || "fetch failed"}`;
      if (i === 0 && !primaryErr) {
        primaryStatus = lastStatus;
        primaryErr = lastErr;
      }
      continue;
    }
    const rawTxt = await res.text();
    let data = {};
    try {
      data = rawTxt ? JSON.parse(rawTxt) : {};
    } catch {
      data = {};
    }

    if (res.ok) {
      const parts = data?.candidates?.[0]?.content?.parts || [];
      let text = parts
        .filter((p) => p && typeof p.text === "string" && !p.thought)
        .map((p) => p.text)
        .join("")
        .trim();
      if (!text) {
        text = parts
          .filter((p) => p && typeof p.text === "string")
          .map((p) => p.text)
          .join("")
          .trim();
      }
      if (!text) {
        lastErr = "Model returned empty text.";
        if (i === 0 && !primaryErr) primaryErr = lastErr;
        continue;
      }
      const groundingChunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const seenUrls = new Set();
      const groundingSources = groundingChunks
        .map((chunk) => ({
          title: String(chunk?.web?.title || chunk?.web?.uri || "").trim(),
          url: String(chunk?.web?.uri || "").trim(),
        }))
        .filter((source) => {
          if (!source.url.startsWith("https://") || seenUrls.has(source.url)) return false;
          seenUrls.add(source.url);
          return true;
        })
        .slice(0, 8);
      const out = { text, model: cand, latencyMs: Date.now() - t0 };
      if (groundingSources.length) out.groundingSources = groundingSources;
      if (cand !== cleanModel) out.fallbackFrom = cleanModel;
      return { ok: true, data: out };
    }

    lastStatus = res.status === 429 || res.status === 503 ? res.status : 502;
    lastErr = formatUpstreamError(res.status, rawTxt, data);
    if (i === 0) {
      primaryStatus = lastStatus;
      primaryErr = lastErr;
    }
    if (res.status === 429) {
      retryAfterSec = 60;
      if (i === 0) primaryRetryAfterSec = 60;
      continue;
    }
    if (res.status === 503) {
      retryAfterSec = 10;
      if (i === 0) primaryRetryAfterSec = 10;
      continue;
    }
    if (i === 0) break;
  }

  return {
    ok: false,
    status: primaryStatus ?? lastStatus,
    error: primaryErr || lastErr,
    retryAfterSec: primaryRetryAfterSec ?? retryAfterSec,
  };
}

async function callOpenAiCompatEdge({
  apiKey,
  endpointUrl,
  model,
  messages,
  temperature = 0.9,
  maxTokens = 2048,
  jsonMode = false,
  provider = "compatible",
  webSearchEnabled = false,
  env,
}) {
  const selectedModel = model || "llama-3.3-70b-versatile";
  const useOpenAiResponses = webSearchEnabled && provider === "openai";
  if (webSearchEnabled && provider === "groq" && ![
    "openai/gpt-oss-20b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-safeguard-20b",
  ].includes(selectedModel)) {
    return {
      ok: false,
      status: 400,
      error: "Groq web search requires openai/gpt-oss-20b, openai/gpt-oss-120b, or openai/gpt-oss-safeguard-20b.",
    };
  }

  let safeUrl;
  let payload;
  if (useOpenAiResponses) {
    safeUrl = "https://api.openai.com/v1/responses";
    payload = {
      model: selectedModel,
      input: (messages || []).map((message) => ({
        role: message.role === "system" ? "developer" : message.role,
        content: message.content || "",
      })),
      tools: [{ type: "web_search", search_context_size: "low" }],
      temperature: Number(temperature ?? 0.9),
      max_output_tokens: Number(maxTokens || 2048),
    };
    if (jsonMode) payload.text = { format: { type: "json_object" } };
  } else {
    try {
      safeUrl = validateOpenAiUrl(endpointUrl, env);
    } catch (err) {
      return { ok: false, status: 400, error: err.message };
    }

    payload = {
      model: selectedModel,
      messages: messages || [],
      temperature: Number(temperature ?? 0.9),
      max_tokens: Number(maxTokens || 2048),
    };
    if (webSearchEnabled && provider === "openrouter") {
      payload.tools = [{
        type: "openrouter:web_search",
        parameters: { max_uses: 2, max_total_results: 6, search_context_size: "low" },
      }];
    }
    if (webSearchEnabled && provider === "groq") {
      payload.tools = [{ type: "browser_search" }];
      payload.tool_choice = "required";
      payload.max_completion_tokens = Number(maxTokens || 2048);
      delete payload.max_tokens;
    }
    if (jsonMode && !(webSearchEnabled && provider === "groq")) {
      payload.response_format = { type: "json_object" };
    }
  }

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (safeUrl.includes("openrouter.ai")) {
    headers["HTTP-Referer"] = "https://council-lab.pages.dev";
    headers["X-Title"] = "Council Lab";
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(safeUrl, {
        method: "POST",
        redirect: "manual",
        headers,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: `Upstream request failed: ${err?.message || "network error"}`,
      };
    }
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: 502,
        error: "Upstream endpoint attempted an HTTP redirect, which is blocked.",
      };
    }

    const rawTxt = await res.text();
    let data = {};
    try {
      data = rawTxt ? JSON.parse(rawTxt) : {};
    } catch {
      data = {};
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 429 ? 429 : 502,
        error: formatUpstreamError(res.status, rawTxt, data),
        retryAfterSec: res.status === 429 ? 30 : null,
      };
    }

    const choiceError = data?.error?.message || data?.choices?.[0]?.error?.message;
    if (choiceError) {
      return { ok: false, status: 502, error: String(choiceError) };
    }

    let text;
    let citations = [];
    let refusal = "";
    let finishReason = "";
    if (useOpenAiResponses) {
      const content = (data?.output || [])
        .filter((item) => item?.type === "message")
        .flatMap((item) => item.content || []);
      text = content
        .filter((part) => part?.type === "output_text")
        .map((part) => part.text || "")
        .join("")
        .trim();
      citations = content.flatMap((part) => part.annotations || []);
    } else {
      const choice = data?.choices?.[0] || {};
      const message = choice.message || {};
      finishReason = String(choice.finish_reason || "");
      refusal = String(message.refusal || "").trim();
      text = extractChatMessageText(message.content);
      citations = message.annotations || message.citations || data?.citations || [];
    }

    if (!text) {
      if (refusal) return { ok: false, status: 502, error: `Model refused request: ${refusal}` };
      if (finishReason === "length") {
        return { ok: false, status: 502, error: "Model reached max_tokens before producing output." };
      }
      if (attempt === 0) continue;
      return { ok: false, status: 502, error: "Upstream endpoint returned empty text." };
    }

    const seen = new Set();
    const groundingSources = (Array.isArray(citations) ? citations : [])
      .map((item) => item?.url_citation || item)
      .map((item) => ({ title: item?.title || item?.url || "", url: item?.url || "" }))
      .filter((item) => item.url.startsWith("https://") && !seen.has(item.url) && seen.add(item.url))
      .slice(0, 8);
    const result = { text, model: data?.model || payload.model, latencyMs: Date.now() - t0 };
    if (groundingSources.length) result.groundingSources = groundingSources;
    return { ok: true, data: result };
  }
}

async function callAnthropicEdge({
  apiKey,
  model,
  messages,
  system,
  temperature = 0.7,
  maxTokens = 2048,
  webSearchEnabled = false,
}) {
  const payload = {
    model,
    messages: messages || [],
    max_tokens: Math.max(1, Number(maxTokens) || 2048),
    temperature: Number(temperature ?? 0.7),
  };
  if (system) {
    payload.system = system;
    if (webSearchEnabled && !system.includes("Use web search when current or changing facts are relevant")) {
      payload.system += "\n\nUse web search when current or changing facts are relevant, and cite sources in the answer.";
    }
  }
  if (webSearchEnabled) {
    payload.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }];
  }

  const startedAt = Date.now();
  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: `Anthropic request failed: ${err?.message || "network error"}`,
    };
  }
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      status: 502,
      error: "Anthropic endpoint attempted an HTTP redirect, which is blocked.",
    };
  }
  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }

  if (!res.ok) {
    return {
      ok: false,
      status: [400, 401, 403, 429].includes(res.status) ? res.status : 502,
      error: formatUpstreamError(res.status, rawText, data),
      retryAfterSec: res.status === 429 ? 30 : null,
    };
  }

  const text = (data?.content || [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text || "")
    .join("")
    .trim();
  if (!text) return { ok: false, status: 502, error: "Anthropic returned empty text." };
  const seen = new Set();
  const groundingSources = (data?.content || []).flatMap((block) => block?.citations || [])
    .map((citation) => ({ title: citation.title || citation.url || "", url: citation.url || "" }))
    .filter((item) => item.url.startsWith("https://") && !seen.has(item.url) && seen.add(item.url))
    .slice(0, 8);
  const result = { text, model: data.model || model, latencyMs: Date.now() - startedAt };
  if (groundingSources.length) result.groundingSources = groundingSources;
  return { ok: true, data: result };
}

export async function onRequest(context) {
  try {
    return await handleRequest(context);
  } catch (err) {
    return jsonResponse(500, {
      error: err?.message || "Internal edge API error.",
    });
  }
}

async function handleRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const isHttps = url.protocol === "https:";
  const clientIp = getClientIp(request);
  const ipHash = await sha256Hex(`${getSigningSecret(env)}:${clientIp}`);
  const trialCfg = getTrialConfig(env);

  const resolveTrialToken = (bodyToken = "") =>
    String(bodyToken || "").trim() ||
    (request.headers.get("X-Trial-Token") || "").trim() ||
    getCookie(request, TRIAL_COOKIE_NAME);

  if (method === "GET") {
    if (path === "/api/health") {
      return jsonResponse(200, { status: "ok", runtime: "cloudflare-pages-functions" });
    }

    if (path === "/api/config") {
      return jsonResponse(200, {
        mode: "edge",
        hasServerKey: false,
        hasOwnerManagedKeys: Boolean(trialCfg.ownerKey),
        guestTrialEnabled: trialCfg.enabled,
        guestTrialSessions: trialCfg.sessionsTotal,
        guestTrialCallsPerSession: trialCfg.callsPerSession,
        webgpuEnabled: true,
        serverRunsEnabled: false,
        sponsorText: env.SPONSOR_BANNER_TEXT || "",
        sponsorUrl: env.SPONSOR_BANNER_URL || "",
      });
    }

    if (path === "/api/models") {
      return jsonResponse(200, { models: CURATED_MODELS });
    }

    if (path === "/api/trial/status") {
      const tok = resolveTrialToken(url.searchParams.get("trialToken") || "");
      const status = await getTrialStatus(tok, ipHash, env, trialCfg);
      return jsonResponse(200, { enabled: trialCfg.enabled, ...status });
    }

    if (path === "/api/runs") {
      const tok = resolveTrialToken();
      if (env.DB && tok && tok.startsWith("trl_")) {
        try {
          const valid = await env.DB.prepare("SELECT 1 FROM guest_trials WHERE trial_token = ?").bind(tok).first();
          if (valid) {
            const { results } = await env.DB.prepare(
              "SELECT id, title, payload_json FROM user_runs WHERE owner_token = ? ORDER BY created_at DESC LIMIT 30"
            )
              .bind(tok)
              .all();
            const runs = (results || []).map((r) => {
              let p = {};
              try {
                p = JSON.parse(r.payload_json);
              } catch {
                p = {};
              }
              return {
                id: r.id,
                title: r.title || p.title || "",
                createdAt: p.createdAt,
                turnCount: Array.isArray(p.messages) ? p.messages.length : 0,
                hasVerdict: Boolean(p.verdict),
              };
            });
            return jsonResponse(200, { runs, cloudSynced: true });
          }
        } catch {
          // Fall back cleanly to client localStorage
        }
      }
      return jsonResponse(200, { runs: [], cloudSynced: false });
    }

    if (path.startsWith("/api/runs/")) {
      const rid = path.slice("/api/runs/".length).replace(/[^a-zA-Z0-9_-]/g, "");
      const tok = resolveTrialToken();
      if (env.DB && tok && rid) {
        try {
          const row = await env.DB.prepare("SELECT payload_json FROM user_runs WHERE id = ? AND owner_token = ?")
            .bind(rid, tok)
            .first();
          if (row?.payload_json) {
            return jsonResponse(200, JSON.parse(row.payload_json));
          }
        } catch {
          // ignore
        }
      }
      return jsonResponse(404, { error: "Run not found" });
    }

    if (path === "/api/metrics") {
      const adminSecret = (env.ADMIN_SECRET || "").trim();
      const provided = (request.headers.get("X-Admin-Secret") || "").trim();
      if (!adminSecret || provided !== adminSecret) {
        return jsonResponse(adminSecret ? 401 : 403, { error: "Admin authorization required." });
      }
      if (!env.DB) return jsonResponse(200, { metrics: {} });
      try {
        const { results } = await env.DB.prepare("SELECT event, count FROM metrics ORDER BY event").all();
        const metrics = {};
        for (const r of results || []) metrics[r.event] = Number(r.count || 0);
        return jsonResponse(200, { metrics });
      } catch {
        return jsonResponse(200, { metrics: {} });
      }
    }

    return jsonResponse(404, { error: "Unknown API endpoint" });
  }

  if (method === "DELETE" && path.startsWith("/api/runs/")) {
    const rid = path.slice("/api/runs/".length).replace(/[^a-zA-Z0-9_-]/g, "");
    const tok = resolveTrialToken();
    if (env.DB && tok && rid) {
      try {
        const res = await env.DB.prepare("DELETE FROM user_runs WHERE id = ? AND owner_token = ?").bind(rid, tok).run();
        return jsonResponse(200, { deleted: Boolean(res?.meta?.changes) });
      } catch {
        return jsonResponse(200, { deleted: false });
      }
    }
    return jsonResponse(403, { error: "Local storage mode active." });
  }

  if (method === "POST") {
    let body = {};
    try {
      const raw = await request.text();
      if (raw.length > 512 * 1024) return jsonResponse(400, { error: "Request body too large." });
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return jsonResponse(400, { error: "Invalid JSON request body." });
    }

    if (path === "/api/metrics") {
      if (checkRateLimit(clientIp, 120, "metrics")) {
        return jsonResponse(429, { ok: false, error: "Metric rate limit." });
      }
      const ev = String(body.event || "").trim();
      if (!ALLOWED_METRICS.has(ev)) return jsonResponse(400, { ok: false, error: "Unsupported metric event." });
      if (env.DB) {
        const now = Math.floor(Date.now() / 1000);
        await env.DB.prepare(
          "INSERT INTO metrics (event, count, updated_at) VALUES (?, 1, ?) ON CONFLICT(event) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at"
        )
          .bind(ev, now)
          .run()
          .catch(() => {});
      }
      return jsonResponse(200, { ok: true });
    }

    if (path === "/api/trial/start-session") {
      if (!trialCfg.enabled) {
        return jsonResponse(403, { ok: false, error: "Guest API trials are disabled. Add your own provider API key." });
      }
      const retry = checkRateLimit(clientIp, 15, "trial_start");
      if (retry) {
        return jsonResponse(429, { ok: false, error: `Too many requests. Retry in ${retry}s.`, retryAfterSec: retry });
      }
      const tok = resolveTrialToken(body.trialToken || "");
      const res = await startTrialSession(tok, ipHash, env, trialCfg);
      const finalTok = res.trial?.trialToken || tok;
      const headers = finalTok ? { "Set-Cookie": buildTrialCookie(finalTok, isHttps) } : {};
      if (!res.ok) {
        return jsonResponse(
          402,
          {
            ok: false,
            error: "Guest API trials are disabled. Add your own provider API key or switch to local WebGPU AI.",
            trial: res.trial,
          },
          headers
        );
      }
      return jsonResponse(200, { ok: true, trial: res.trial }, headers);
    }

    if (path === "/api/test-key") {
      const provider = String(body.provider || "gemini").toLowerCase();
      if (provider === "anthropic") {
        const key = String(body.apiKey || "").trim();
        if (!key) return jsonResponse(400, { ok: false, error: "Please enter your Anthropic API key." });
        const out = await callAnthropicEdge({
          apiKey: key,
          model: body.model || "claude-haiku-5-5",
          messages: [{ role: "user", content: "Reply with OK" }],
          maxTokens: 256,
        });
        if (!out.ok) return jsonResponse(200, { ok: false, error: out.error });
        return jsonResponse(200, { ok: true, model: out.data.model, latencyMs: out.data.latencyMs });
      }
      if (provider !== "gemini") {
        const key = String(body.apiKey || "").trim();
        if (!key) return jsonResponse(400, { ok: false, error: "Please enter your provider API key." });
        const out = await callOpenAiCompatEdge({
          apiKey: key,
          endpointUrl: body.endpointUrl,
          model: body.model || "llama-3.3-70b-versatile",
          messages: [{ role: "user", content: "Reply with OK" }],
          temperature: 0,
          maxTokens: 256,
          env,
        });
        if (!out.ok) return jsonResponse(200, { ok: false, error: out.error });
        return jsonResponse(200, { ok: true, model: out.data.model, latencyMs: out.data.latencyMs });
      }

      const key = String(body.apiKey || "").trim();
      if (!key) return jsonResponse(400, { ok: false, error: "Please enter a Gemini API key." });
      const out = await callGeminiEdge({
        apiKey: key,
        model: body.model || "gemini-2.5-flash-lite",
        contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }],
        temperature: 0,
        maxOutputTokens: 256,
      });
      if (!out.ok) return jsonResponse(200, { ok: false, error: out.error });
      return jsonResponse(200, { ok: true, model: out.data.model, latencyMs: out.data.latencyMs });
    }

    if (path === "/api/generate") {
      const userKey = String(body.apiKey || "").trim();
      let apiKey = userKey;
      let authSource = "byok";
      let trialResult = null;
      const extraHeaders = {};

      if (!apiKey) {
        const retry = checkRateLimit(clientIp, 20, "trial_gen");
        if (retry) {
          return jsonResponse(429, { error: `Rate limit reached. Retry in ${retry}s.`, retryAfterSec: retry });
        }
        const tok = resolveTrialToken(body.trialToken || "");
        if (!tok || !trialCfg.enabled) {
          return jsonResponse(400, {
            error: "Add your own Gemini API key or use In-Browser AI to run sessions.",
          });
        }
        const consumed = await consumeTrialCall(tok, env, trialCfg);
        if (!consumed.ok) {
          return jsonResponse(consumed.status, { error: consumed.error });
        }
        apiKey = trialCfg.ownerKey;
        authSource = "trial";
        trialResult = consumed;
        if (consumed.nextCookieToken) {
          extraHeaders["Set-Cookie"] = buildTrialCookie(consumed.nextCookieToken, isHttps);
        }
      }

      const out = await callGeminiEdge({
        apiKey,
        model: body.model,
        contents: body.contents,
        systemInstruction: body.systemInstruction,
        temperature: body.temperature,
        maxOutputTokens: body.maxOutputTokens,
        responseMimeType: body.responseMimeType,
        useGoogleSearch: Boolean(body.useGoogleSearch),
      });

      if (!out.ok) {
        if (trialResult?.refund) await trialResult.refund();
        const errPayload = { error: out.error };
        if (out.retryAfterSec) errPayload.retryAfterSec = out.retryAfterSec;
        return jsonResponse(out.status, errPayload);
      }

      const payload = { ...out.data, authSource };
      if (trialResult?.trial) payload.trial = trialResult.trial;
      return jsonResponse(200, payload, extraHeaders);
    }

    if (path === "/api/openai-compat") {
      const userKey = String(body.apiKey || "").trim();
      const ownerGroq = String(env.OWNER_PAID_GROQ_KEY || "").trim();
      let apiKey = userKey;
      let authSource = "byok";
      let trialResult = null;
      const extraHeaders = {};

      if (!apiKey) {
        const tok = resolveTrialToken(body.trialToken || "");
        if (!tok || !ownerGroq || !trialCfg.enabled) {
          return jsonResponse(400, { error: "Please enter your Groq / OpenAI-compatible API key." });
        }
        const consumed = await consumeTrialCall(tok, env, trialCfg);
        if (!consumed.ok) return jsonResponse(consumed.status, { error: consumed.error });
        apiKey = ownerGroq;
        authSource = "trial";
        trialResult = consumed;
        if (consumed.nextCookieToken) {
          extraHeaders["Set-Cookie"] = buildTrialCookie(consumed.nextCookieToken, isHttps);
        }
      }

      const out = await callOpenAiCompatEdge({
        apiKey,
        endpointUrl: body.endpointUrl,
        model: body.model,
        messages: body.messages,
        temperature: body.temperature,
        maxTokens: body.maxTokens,
        jsonMode: Boolean(body.jsonMode),
        provider: String(body.provider || "compatible").toLowerCase(),
        webSearchEnabled: Boolean(body.webSearchEnabled),
        env,
      });

      if (!out.ok) {
        if (trialResult?.refund) await trialResult.refund();
        const errPayload = { error: out.error };
        if (out.retryAfterSec) errPayload.retryAfterSec = out.retryAfterSec;
        return jsonResponse(out.status, errPayload);
      }

      const payload = { ...out.data, authSource };
      if (trialResult?.trial) payload.trial = trialResult.trial;
      return jsonResponse(200, payload, extraHeaders);
    }

    if (path === "/api/anthropic") {
      const key = String(body.apiKey || "").trim();
      if (!key) return jsonResponse(400, { error: "Please enter your Anthropic API key." });
      const out = await callAnthropicEdge({
        apiKey: key,
        model: body.model || "claude-haiku-5-5",
        messages: body.messages,
        system: body.system,
        temperature: body.temperature,
        maxTokens: body.max_tokens,
        webSearchEnabled: Boolean(body.webSearchEnabled),
      });
      if (!out.ok) {
        const errorPayload = { error: out.error };
        if (out.retryAfterSec) errorPayload.retryAfterSec = out.retryAfterSec;
        return jsonResponse(out.status, errorPayload);
      }
      return jsonResponse(200, out.data);
    }

    if (path === "/api/runs") {
      const tok = resolveTrialToken();
      if (env.DB && tok && tok.startsWith("trl_")) {
        try {
          const valid = await env.DB.prepare("SELECT 1 FROM guest_trials WHERE trial_token = ?").bind(tok).first();
          if (valid) {
            let rid = String(body.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
            if (!rid) rid = `council_${Date.now()}`;
            const existing = await env.DB.prepare("SELECT owner_token FROM user_runs WHERE id = ?").bind(rid).first();
            if (existing && existing.owner_token !== tok) {
              rid = `council_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            }
            const safePayload = { ...body, id: rid };
            const title = String(body.title || "").slice(0, 120);
            const now = Math.floor(Date.now() / 1000);
            await env.DB.prepare(
              "INSERT INTO user_runs (id, owner_token, title, payload_json, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, payload_json = excluded.payload_json WHERE user_runs.owner_token = excluded.owner_token"
            )
              .bind(rid, tok, title, JSON.stringify(safePayload), now)
              .run();
            return jsonResponse(200, { id: rid, saved: true, cloudSynced: true });
          }
        } catch {
          // Fall back cleanly to client localStorage
        }
      }
      return jsonResponse(200, { id: body.id || `local_${Date.now()}`, saved: false, clientOnly: true });
    }
  }

  return jsonResponse(404, { error: "Unknown API endpoint" });
}
