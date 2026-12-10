"""Upstream Gemini and OpenAI-compatible REST proxy calls."""

from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from backend import config
from backend.security import NoRedirectHandler, UpstreamAPIError, validate_openai_endpoint


def parse_retry_after_seconds(err_body: str) -> int | None:
    for pattern in (r'"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"', r"Please retry in (\d+(?:\.\d+)?)s"):
        match = re.search(pattern, err_body)
        if match:
            return max(1, int(float(match.group(1)) + 1))
    return None


def extract_gemini_text(data: dict) -> str:
    candidates = data.get("candidates") or []
    if not candidates:
        prompt_fb = data.get("promptFeedback")
        if prompt_fb:
            raise UpstreamAPIError(f"Blocked by safety filter: {json.dumps(prompt_fb)}", status_code=400)
        raise UpstreamAPIError(f"Empty candidates from Gemini API: {json.dumps(data)[:350]}")
    cand = candidates[0]
    parts = ((cand.get("content") or {}).get("parts")) or []
    texts = [p.get("text", "") for p in parts if isinstance(p, dict) and "text" in p and not p.get("thought")]
    if not texts:
        texts = [p.get("text", "") for p in parts if isinstance(p, dict) and "text" in p]
    result = "".join(texts).strip()
    if not result:
        finish_reason = cand.get("finishReason", "UNKNOWN")
        raise UpstreamAPIError(f"Model returned empty text (finishReason={finish_reason}).")
    return result


def extract_gemini_grounding_sources(data: dict) -> list[dict[str, str]]:
    candidates = data.get("candidates") or []
    grounding = (candidates[0] or {}).get("groundingMetadata") or {} if candidates else {}
    sources = []
    seen_urls = set()
    for chunk in grounding.get("groundingChunks") or []:
        web = chunk.get("web") or {}
        url = str(web.get("uri") or "").strip()
        title = str(web.get("title") or "").strip()
        if url.startswith("https://") and url not in seen_urls:
            sources.append({"title": title or url, "url": url})
            seen_urls.add(url)
        if len(sources) >= 8:
            break
    return sources


def extract_url_citation_sources(items: list | None) -> list[dict[str, str]]:
    sources = []
    seen_urls = set()
    for item in items or []:
        if not isinstance(item, dict):
            continue
        citation = item.get("url_citation") or item
        url = str(citation.get("url") or "").strip()
        title = str(citation.get("title") or "").strip()
        if url.startswith("https://") and url not in seen_urls:
            sources.append({"title": title or url, "url": url})
            seen_urls.add(url)
        if len(sources) >= 8:
            break
    return sources


def call_gemini_rest(
    *,
    api_key: str,
    model: str,
    contents: list[dict],
    system_instruction: str | None = None,
    temperature: float = 0.95,
    max_output_tokens: int = 4096,
    response_mime_type: str | None = None,
    use_google_search: bool = False,
    budget_sec: float = config.MAX_GENERATION_BUDGET_SEC,
) -> dict:
    clean_model = model.strip().removeprefix("models/")
    candidates = [clean_model] + [m for m in config.FALLBACK_MODELS if m != clean_model]
    if response_mime_type == "application/json":
        candidates = [m for m in candidates if not m.startswith("gemma")] or candidates

    effective_max_tokens = max(int(max_output_tokens), 4096)
    payload: dict = {
        "contents": contents,
        "generationConfig": {
            "temperature": temperature,
            "maxOutputTokens": effective_max_tokens,
        },
    }
    if system_instruction:
        instruction = system_instruction
        if use_google_search:
            instruction += (
                " Use Google Search when current or changing factual information would materially "
                "improve the answer; do not search for self-contained or subjective requests."
            )
        payload["systemInstruction"] = {"parts": [{"text": instruction}]}
    if response_mime_type:
        payload["generationConfig"]["responseMimeType"] = response_mime_type
    if use_google_search:
        payload["tools"] = [{"google_search": {}}]

    body = json.dumps(payload).encode("utf-8")
    deadline = time.monotonic() + max(5.0, budget_sec)
    last_503_msg = ""
    last_429_msg = ""
    min_429_retry: int | None = None
    last_err_msg = ""

    for cand_idx, cand_model in enumerate(candidates):
        if time.monotonic() >= deadline:
            break
        encoded = urllib.parse.quote(cand_model, safe="-._")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{encoded}:generateContent"
        attempts = 2 if cand_idx == 0 else 1
        for attempt in range(attempts):
            remaining_sec = deadline - time.monotonic()
            if remaining_sec <= 1.0:
                break
            req_timeout = min(25.0, remaining_sec)
            req = urllib.request.Request(
                url,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "x-goog-api-key": api_key,
                },
            )
            t0 = time.perf_counter()
            try:
                with urllib.request.urlopen(req, timeout=req_timeout) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    res = {
                        "text": extract_gemini_text(data),
                        "model": cand_model,
                        "latencyMs": int((time.perf_counter() - t0) * 1000),
                    }
                    sources = extract_gemini_grounding_sources(data)
                    if sources:
                        res["groundingSources"] = sources
                    if cand_model != clean_model:
                        res["fallbackFrom"] = clean_model
                    return res
            except UpstreamAPIError as exc:
                if not last_err_msg or cand_idx == 0:
                    last_err_msg = str(exc)
                break
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                msg = f"HTTP {exc.code}: {err_body}"
                if not last_err_msg or cand_idx == 0:
                    last_err_msg = msg
                if exc.code == 429:
                    retry_sec = parse_retry_after_seconds(err_body) or 60
                    if not last_429_msg or cand_idx == 0:
                        last_429_msg = msg
                    if min_429_retry is None or retry_sec < min_429_retry:
                        min_429_retry = retry_sec
                    break
                if exc.code == 503:
                    if not last_503_msg or cand_idx == 0:
                        last_503_msg = msg
                    if attempt == 0 and cand_idx == 0 and (deadline - time.monotonic()) > 4.0:
                        time.sleep(1.5)
                        continue
                    break
                if cand_idx > 0:
                    break
                raise UpstreamAPIError(msg, status_code=502) from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                if not last_err_msg or cand_idx == 0:
                    last_err_msg = f"Network/timeout error on {cand_model}: {exc}"
                break

    if last_429_msg:
        raise UpstreamAPIError(last_429_msg, status_code=429, retry_after_sec=min_429_retry)
    if last_503_msg:
        raise UpstreamAPIError(last_503_msg, status_code=503, retry_after_sec=10)
    raise UpstreamAPIError(last_err_msg or "Upstream Gemini request timed out.")


def call_openai_compat_rest(
    *,
    api_key: str,
    endpoint_url: str,
    model: str,
    messages: list[dict],
    temperature: float = 0.9,
    max_tokens: int = 2048,
    json_mode: bool = False,
    provider: str = "compatible",
    web_search_enabled: bool = False,
) -> dict:
    provider = provider.strip().lower()
    if web_search_enabled and provider == "groq" and model not in {
        "openai/gpt-oss-20b",
        "openai/gpt-oss-120b",
        "openai/gpt-oss-safeguard-20b",
    }:
        raise UpstreamAPIError(
            "Groq web search requires openai/gpt-oss-20b, openai/gpt-oss-120b, "
            "or openai/gpt-oss-safeguard-20b.",
            status_code=400,
        )

    use_openai_responses = web_search_enabled and provider == "openai"
    if use_openai_responses:
        safe_url = "https://api.openai.com/v1/responses"
        payload: dict = {
            "model": model,
            "input": [
                {
                    "role": "developer" if message.get("role") == "system" else message.get("role"),
                    "content": message.get("content", ""),
                }
                for message in messages
            ],
            "tools": [{"type": "web_search", "search_context_size": "low"}],
            "temperature": temperature,
            "max_output_tokens": max_tokens,
        }
        if json_mode:
            payload["text"] = {"format": {"type": "json_object"}}
    else:
        safe_url = validate_openai_endpoint(endpoint_url)
        payload = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if web_search_enabled and provider == "openrouter":
            payload["tools"] = [{
                "type": "openrouter:web_search",
                "parameters": {
                    "max_uses": 2,
                    "max_total_results": 6,
                    "search_context_size": "low",
                },
            }]
        if web_search_enabled and provider == "groq":
            payload["tools"] = [{"type": "browser_search"}]
            payload["tool_choice"] = "required"
            payload["max_completion_tokens"] = max_tokens
            payload.pop("max_tokens")
        if json_mode and not (web_search_enabled and provider == "groq"):
            payload["response_format"] = {"type": "json_object"}

    req = urllib.request.Request(
        safe_url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "CouncilLab/2.2",
        },
    )
    opener = urllib.request.build_opener(NoRedirectHandler)
    t0 = time.perf_counter()
    try:
        with opener.open(req, timeout=40) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            if use_openai_responses:
                output_items = data.get("output") or []
                content = [
                    part
                    for item in output_items
                    if item.get("type") == "message"
                    for part in item.get("content") or []
                ]
                text = "".join(
                    part.get("text", "")
                    for part in content
                    if part.get("type") == "output_text"
                ).strip()
                citations = [
                    annotation
                    for part in content
                    for annotation in part.get("annotations") or []
                ]
            else:
                message = ((data.get("choices") or [{}])[0].get("message") or {})
                text = (message.get("content") or "").strip()
                citations = message.get("annotations") or message.get("citations") or data.get("citations")
            if not text:
                raise UpstreamAPIError("OpenAI-compatible endpoint returned empty text.")
            result = {
                "text": text,
                "model": data.get("model") or model,
                "latencyMs": int((time.perf_counter() - t0) * 1000),
            }
            sources = extract_url_citation_sources(citations)
            if sources:
                result["groundingSources"] = sources
            return result
    except UpstreamAPIError:
        raise
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        if exc.code == 429:
            raise UpstreamAPIError(f"HTTP 429: {err_body}", status_code=429, retry_after_sec=30) from exc
        raise UpstreamAPIError(f"HTTP {exc.code}: {err_body}", status_code=502) from exc
    except (urllib.error.URLError, TimeoutError) as exc:
        raise UpstreamAPIError(f"Network/timeout error: {exc}", status_code=502) from exc


def call_anthropic_rest(
    *,
    api_key: str,
    model: str,
    messages: list[dict],
    system_instruction: str | None = None,
    temperature: float = 0.7,
    max_tokens: int = 2048,
    web_search_enabled: bool = False,
) -> dict:
    payload: dict = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max(1, int(max_tokens)),
    }
    if system_instruction:
        payload["system"] = system_instruction
        search_instruction = "Use web search when current or changing facts are relevant"
        if web_search_enabled and search_instruction not in system_instruction:
            payload["system"] += (
                "\n\nUse web search when current or changing facts are relevant, "
                "and cite sources in the answer."
            )
    if web_search_enabled:
        payload["tools"] = [{
            "type": "web_search_20250305",
            "name": "web_search",
            "max_uses": 2,
        }]

    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "anthropic-version": "2023-06-01",
            "User-Agent": "CouncilLab/2.2",
        },
    )
    opener = urllib.request.build_opener(NoRedirectHandler)
    t0 = time.perf_counter()
    try:
        with opener.open(req, timeout=40) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            blocks = data.get("content") or []
            text = "".join(
                block.get("text", "")
                for block in blocks
                if isinstance(block, dict) and block.get("type") == "text"
            ).strip()
            if not text:
                raise UpstreamAPIError("Anthropic returned empty text.")
            result = {
                "text": text,
                "model": data.get("model") or model,
                "latencyMs": int((time.perf_counter() - t0) * 1000),
            }
            sources = extract_url_citation_sources([
                citation
                for block in blocks
                if isinstance(block, dict)
                for citation in block.get("citations") or []
            ])
            if sources:
                result["groundingSources"] = sources
            return result
    except UpstreamAPIError:
        raise
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        try:
            error = json.loads(err_body).get("error", {}).get("message")
        except (json.JSONDecodeError, AttributeError):
            error = ""
        status = exc.code if exc.code in (400, 401, 403, 429) else 502
        retry_after = 30 if exc.code == 429 else None
        raise UpstreamAPIError(error or f"Anthropic HTTP {exc.code}: {err_body[:220]}", status_code=status, retry_after_sec=retry_after) from exc
    except (urllib.error.URLError, TimeoutError) as exc:
        raise UpstreamAPIError(f"Anthropic network/timeout error: {exc}", status_code=502) from exc
