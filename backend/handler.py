"""HTTP request handler and route dispatch for Council Lab."""

from __future__ import annotations

import gzip
import http.cookies
import json
import mimetypes
import urllib.parse
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend import billing, config
from backend.llm_proxy import call_anthropic_rest, call_gemini_rest, call_openai_compat_rest
from backend.security import (
    UpstreamAPIError,
    check_ip_rate_limit,
    is_admin_authorized,
    is_safe_http_url,
    resolve_client_ip,
)

STATIC_TEXT_EXTS = {".html", ".js", ".mjs", ".css", ".svg", ".json"}
TRIAL_COOKIE_NAME = "cl_trial_token"
CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://esm.run https://cdn.jsdelivr.net 'wasm-unsafe-eval'; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com; "
    "img-src 'self' data: blob:; "
    "worker-src 'self' blob:; "
    "connect-src 'self' https://generativelanguage.googleapis.com https://api.groq.com "
    "https://api.openai.com https://openrouter.ai https://api.together.xyz https://api.anthropic.com "
    "https://esm.run https://cdn.jsdelivr.net https://huggingface.co https://*.hf.co "
    "https://raw.githubusercontent.com; "
    "frame-ancestors 'self'; "
    "base-uri 'self'; "
    "object-src 'none'"
)


def list_saved_runs() -> list[dict]:
    runs = []
    for file in sorted(config.RUNS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:50]:
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
            runs.append(
                {
                    "id": data.get("id", file.stem),
                    "createdAt": data.get("createdAt"),
                    "title": data.get("title") or (data.get("config", {}).get("triggerThought", "")[:65]),
                    "turnCount": len(data.get("messages", [])),
                    "hasVerdict": bool(data.get("verdict")),
                }
            )
        except Exception:
            continue
    return runs


class CouncilHandler(BaseHTTPRequestHandler):
    server_version = "CouncilLab/3.0"

    def setup(self) -> None:
        super().setup()
        try:
            self.request.settimeout(30.0)
        except Exception:
            pass

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        msg = format % args if args else format
        if " 50" in msg or " 40" in msg:
            config.logger.warning("%s %s", self.client_address[0], msg)

    def _client_ip(self) -> str:
        return resolve_client_ip(self.headers, self.client_address[0])

    def _get_cookie(self, name: str) -> str:
        raw_cookie = self.headers.get("Cookie") or ""
        if not raw_cookie:
            return ""
        jar: http.cookies.SimpleCookie = http.cookies.SimpleCookie()
        try:
            jar.load(raw_cookie)
        except Exception:
            return ""
        morsel = jar.get(name)
        return morsel.value.strip() if morsel else ""

    def _get_trial_token(self, explicit_token: str = "") -> str:
        return (
            (explicit_token or "").strip()
            or (self.headers.get("X-Trial-Token") or "").strip()
            or self._get_cookie(TRIAL_COOKIE_NAME)
        )

    def _resolve_runs_owner_token(self) -> str:
        """Resolve a verified trial token for cloud-synced history."""
        trl_tok = self._get_trial_token()
        if trl_tok and billing.is_valid_trial_token(trl_tok):
            return trl_tok
        return ""

    def _send_security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP_POLICY)

    def send_json(self, status: int, payload: dict | list, extra_headers: dict[str, str] | None = None) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(raw)

    def _read_raw_body(self) -> tuple[bytes | None, str | None]:
        raw_len = self.headers.get("Content-Length", "0").strip()
        try:
            length = int(raw_len)
        except ValueError:
            return None, "Invalid Content-Length header."
        if length < 0:
            return None, "Negative Content-Length header is not allowed."
        if length > config.MAX_BODY_BYTES:
            return None, "Request body too large."
        if length == 0:
            return b"{}", None
        return self.rfile.read(length), None

    def _resolve_execution_auth(
        self,
        user_supplied_key: str,
        provider: str = "gemini",
        *,
        trial_token: str = "",
    ) -> tuple[str, str, dict | None]:
        """Return the API key and auth source, reserving a guest call when enabled."""
        user_key = (user_supplied_key or "").strip()
        if user_key:
            return user_key, "byok", None

        t_tok = self._get_trial_token(trial_token)
        if t_tok and config.ALLOW_GUEST_TRIAL:
            owner_key = config.OWNER_PAID_GROQ_KEY if provider == "groq" else (config.OWNER_PAID_GEMINI_KEY or config.DEFAULT_API_KEY)
            if not owner_key:
                raise UpstreamAPIError("No shared API trial is available. Add your own provider API key.", status_code=503)
            trial_rec, t_status = billing.reserve_trial_call(t_tok)
            if t_status == "no_calls_left":
                raise UpstreamAPIError(
                    "No shared API trial is available. Add your own provider API key.",
                    status_code=402,
                )
            if t_status != "ok" or not trial_rec:
                raise UpstreamAPIError("Invalid or expired session token.", status_code=401)
            return owner_key, "trial", trial_rec

        if config.ALLOW_SERVER_KEY and provider == "gemini" and config.DEFAULT_API_KEY:
            return config.DEFAULT_API_KEY, "server_demo", None
        return "", "none", None

    def _resolve_gemini_key(self, user_supplied_key: str) -> tuple[str, bool]:
        user_key = (user_supplied_key or "").strip()
        if user_key:
            return user_key, False
        if config.ALLOW_SERVER_KEY and config.DEFAULT_API_KEY:
            return config.DEFAULT_API_KEY, True
        return "", False

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/health":
            self.send_json(HTTPStatus.OK, {"status": "ok"})
            return

        if path == "/robots.txt":
            raw = b"User-agent: *\nAllow: /\nDisallow: /api/\n"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return

        if path == "/api/config":
            sponsor_url = config.SPONSOR_BANNER_URL if is_safe_http_url(config.SPONSOR_BANNER_URL) else ""
            has_trial_key = bool(config.OWNER_PAID_GEMINI_KEY or config.DEFAULT_API_KEY)
            self.send_json(
                HTTPStatus.OK,
                {
                    "mode": "server",
                    "hasServerKey": bool(config.ALLOW_SERVER_KEY and config.DEFAULT_API_KEY),
                    "hasOwnerManagedKeys": bool(config.OWNER_PAID_GEMINI_KEY or config.OWNER_PAID_GROQ_KEY),
                    "guestTrialEnabled": bool(config.ALLOW_GUEST_TRIAL and has_trial_key),
                    "guestTrialSessions": config.GUEST_TRIAL_SESSIONS,
                    "guestTrialCallsPerSession": config.GUEST_TRIAL_CALLS_PER_SESSION,
                    "webgpuEnabled": False,
                    "serverRunsEnabled": config.ALLOW_SERVER_RUNS,
                    "sponsorText": config.SPONSOR_BANNER_TEXT,
                    "sponsorUrl": sponsor_url,
                },
            )
            return

        if path == "/api/trial/status":
            qs = urllib.parse.parse_qs(parsed.query)
            tok = self._get_trial_token(qs.get("trialToken", [""])[0])
            has_trial_key = bool(config.OWNER_PAID_GEMINI_KEY or config.DEFAULT_API_KEY)
            enabled = bool(config.ALLOW_GUEST_TRIAL and has_trial_key)
            status = billing.get_trial_status(tok, self._client_ip()) if enabled else {
                "trialToken": "",
                "sessionsTotal": 0,
                "sessionsUsed": 0,
                "sessionsRemaining": 0,
                "activeCallsRemaining": 0,
            }
            self.send_json(HTTPStatus.OK, {"enabled": enabled, **status})
            return

        if path == "/api/models":
            qs = urllib.parse.parse_qs(parsed.query)
            api_key, _ = self._resolve_gemini_key(qs.get("apiKey", [""])[0])
            default_models = [{"id": m, "label": l} for m, l in config.CURATED_MODELS]
            if not api_key:
                self.send_json(HTTPStatus.OK, {"models": default_models})
                return
            try:
                req = urllib.request.Request(
                    "https://generativelanguage.googleapis.com/v1beta/models",
                    headers={"x-goog-api-key": api_key},
                )
                with urllib.request.urlopen(req, timeout=15) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                available = {
                    m.get("name", "").replace("models/", "")
                    for m in data.get("models", [])
                    if "generateContent" in m.get("supportedGenerationMethods", [])
                }
                models = [{"id": mid, "label": lbl} for mid, lbl in config.CURATED_MODELS if mid in available]
                self.send_json(HTTPStatus.OK, {"models": models or default_models})
            except Exception:
                self.send_json(HTTPStatus.OK, {"models": default_models})
            return

        if path == "/api/metrics":
            if not is_admin_authorized(self.headers):
                status = HTTPStatus.FORBIDDEN if not config.ADMIN_SECRET else HTTPStatus.UNAUTHORIZED
                self.send_json(status, {"error": "Admin authorization required."})
                return
            self.send_json(HTTPStatus.OK, {"metrics": billing.get_metrics()})
            return

        if path == "/api/runs":
            owner_tok = self._resolve_runs_owner_token()
            if owner_tok:
                self.send_json(HTTPStatus.OK, {"runs": billing.list_user_runs(owner_tok), "cloudSynced": True})
                return
            if not config.ALLOW_SERVER_RUNS:
                self.send_json(HTTPStatus.OK, {"runs": [], "cloudSynced": False})
                return
            self.send_json(HTTPStatus.OK, {"runs": list_saved_runs(), "cloudSynced": True})
            return

        if path.startswith("/api/runs/"):
            safe_id = "".join(c for c in path[len("/api/runs/") :].strip("/") if c.isalnum() or c in "-_")
            owner_tok = self._resolve_runs_owner_token()
            if owner_tok:
                run_data = billing.get_user_run(owner_tok, safe_id)
                if not run_data:
                    self.send_json(HTTPStatus.NOT_FOUND, {"error": "Run not found"})
                    return
                self.send_json(HTTPStatus.OK, run_data)
                return
            if not config.ALLOW_SERVER_RUNS:
                self.send_json(HTTPStatus.FORBIDDEN, {"error": "Shared server run storage is disabled in public mode."})
                return
            target = config.RUNS_DIR / f"{safe_id}.json"
            if not safe_id or not target.exists():
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Run not found"})
                return
            self.send_json(HTTPStatus.OK, json.loads(target.read_text(encoding="utf-8")))
            return

        self._serve_static(path)

    def _serve_static(self, path: str) -> None:
        rel = "index.html" if path == "/" else path.lstrip("/")
        static_root = config.STATIC_DIR.resolve()
        target = (config.STATIC_DIR / rel).resolve()
        if not target.is_relative_to(static_root) or not target.is_file():
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        ext = target.suffix.lower()
        mime, _ = mimetypes.guess_type(str(target))
        if ext in (".js", ".mjs"):
            mime = "application/javascript"
        elif ext == ".css":
            mime = "text/css"
        elif ext == ".svg":
            mime = "image/svg+xml"

        content = target.read_bytes()
        accept_enc = (self.headers.get("Accept-Encoding") or "").lower()
        use_gzip = ext in STATIC_TEXT_EXTS and "gzip" in accept_enc and len(content) > 1024
        if use_gzip:
            content = gzip.compress(content, compresslevel=5)

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", f"{mime or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-cache")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        raw_bytes, body_err = self._read_raw_body()
        if body_err is not None or raw_bytes is None:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": body_err or "Invalid request body."})
            return

        try:
            body = json.loads(raw_bytes.decode("utf-8")) if raw_bytes else {}
            if not isinstance(body, dict):
                raise ValueError("JSON root must be an object.")
        except Exception as exc:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return

        if path == "/api/metrics":
            retry = check_ip_rate_limit(self._client_ip(), 120, bucket="metrics")
            if retry:
                self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {"ok": False, "error": "Metric rate limit."})
                return
            raw_ev = str(body.get("event") or "").strip()
            if raw_ev not in config.ALLOWED_METRIC_EVENTS:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Unsupported metric event."})
                return
            billing.increment_metric(raw_ev)
            self.send_json(HTTPStatus.OK, {"ok": True})
            return

        if path == "/api/trial/start-session":
            self._handle_trial_start_session(body)
            return

        if path == "/api/test-key":
            self._handle_test_key(body)
            return

        if path == "/api/openai-compat":
            self._handle_openai_compat(body)
            return

        if path == "/api/anthropic":
            self._handle_anthropic(body)
            return

        if path == "/api/generate":
            self._handle_generate(body)
            return

        if path == "/api/runs":
            owner_tok = self._resolve_runs_owner_token()
            if owner_tok:
                saved_id = billing.save_user_run(
                    owner_tok,
                    str(body.get("id") or ""),
                    str(body.get("title") or ""),
                    body,
                )
                self.send_json(HTTPStatus.OK, {"id": saved_id, "saved": True, "cloudSynced": True})
                return
            if not config.ALLOW_SERVER_RUNS:
                self.send_json(HTTPStatus.OK, {"id": body.get("id") or f"local_{uuid.uuid4().hex[:8]}", "saved": False, "clientOnly": True})
                return
            run_id = body.get("id") or f"council_{uuid.uuid4().hex[:12]}"
            safe_id = "".join(c for c in run_id if c.isalnum() or c in "-_")
            body["id"] = safe_id
            (config.RUNS_DIR / f"{safe_id}.json").write_text(json.dumps(body, indent=2, ensure_ascii=False), encoding="utf-8")
            self.send_json(HTTPStatus.OK, {"id": safe_id, "saved": True, "cloudSynced": True})
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint"})

    def _handle_trial_start_session(self, body: dict) -> None:
        has_trial_key = bool(config.OWNER_PAID_GEMINI_KEY or config.DEFAULT_API_KEY)
        if not config.ALLOW_GUEST_TRIAL or not has_trial_key:
            self.send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Guest API trials are disabled. Add your own provider API key."})
            return
        retry = check_ip_rate_limit(self._client_ip(), 20, bucket="trial_start")
        if retry:
            self.send_json(
                HTTPStatus.TOO_MANY_REQUESTS,
                {"ok": False, "error": f"Too many trial session starts. Retry in {retry}s.", "retryAfterSec": retry},
            )
            return
        tok = self._get_trial_token(body.get("trialToken") or "")
        trial_rec, status_msg = billing.start_trial_session(tok, self._client_ip())
        final_tok = trial_rec.get("trialToken") or tok
        cookie_headers = (
            {"Set-Cookie": f"{TRIAL_COOKIE_NAME}={final_tok}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax"}
            if final_tok
            else None
        )
        if status_msg == "limit_reached":
            self.send_json(
                HTTPStatus.PAYMENT_REQUIRED,
                {
                    "ok": False,
                    "error": "Guest API trials are disabled. Add your own provider API key or switch to local WebGPU AI.",
                    "trial": trial_rec,
                },
                extra_headers=cookie_headers,
            )
            return
        billing.increment_metric("debates_started")
        self.send_json(HTTPStatus.OK, {"ok": True, "trial": trial_rec}, extra_headers=cookie_headers)

    def _handle_test_key(self, body: dict) -> None:
        provider = (body.get("provider") or "gemini").strip().lower()
        if provider == "anthropic":
            api_key = (body.get("apiKey") or "").strip()
            if not api_key:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Please enter your Anthropic API key first."})
                return
            try:
                res = call_anthropic_rest(
                    api_key=api_key,
                    model=(body.get("model") or "claude-haiku-5-5").strip(),
                    messages=[{"role": "user", "content": "Reply with OK"}],
                    max_tokens=16,
                )
                self.send_json(HTTPStatus.OK, {"ok": True, "model": res["model"], "latencyMs": res["latencyMs"]})
            except UpstreamAPIError as exc:
                self.send_json(HTTPStatus.OK, {"ok": False, "error": str(exc)})
            return
        if provider in ("compatible", "groq", "openai", "openrouter"):
            api_key = (body.get("apiKey") or "").strip()
            if not api_key:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Please enter your provider API key first."})
                return
            try:
                res = call_openai_compat_rest(
                    api_key=api_key,
                    endpoint_url=(body.get("endpointUrl") or "https://api.groq.com/openai/v1/chat/completions").strip(),
                    model=(body.get("model") or "llama-3.3-70b-versatile").strip(),
                    messages=[{"role": "user", "content": "Reply with OK"}],
                    temperature=0.0,
                    max_tokens=16,
                )
                self.send_json(HTTPStatus.OK, {"ok": True, "model": res["model"], "latencyMs": res["latencyMs"]})
            except Exception as exc:
                self.send_json(HTTPStatus.OK, {"ok": False, "error": str(exc)})
            return

        api_key, using_server = self._resolve_gemini_key(body.get("apiKey") or "")
        if not api_key:
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Please enter a Gemini API key first."})
            return
        if using_server:
            retry = check_ip_rate_limit(self._client_ip(), config.SERVER_KEY_RPM_LIMIT, bucket="server_key")
            if retry:
                self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {"ok": False, "error": "Server demo rate limit reached.", "retryAfterSec": retry})
                return
        try:
            res = call_gemini_rest(
                api_key=api_key,
                model=(body.get("model") or "gemini-2.5-flash-lite").strip(),
                contents=[{"role": "user", "parts": [{"text": "Reply with OK"}]}],
                temperature=0.0,
                max_output_tokens=4096,
            )
            self.send_json(HTTPStatus.OK, {"ok": True, "model": res["model"], "latencyMs": res["latencyMs"]})
        except Exception as exc:
            self.send_json(HTTPStatus.OK, {"ok": False, "error": str(exc)})

    def _handle_anthropic(self, body: dict) -> None:
        api_key = (body.get("apiKey") or "").strip()
        if not api_key:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Please enter your Anthropic API key."})
            return
        try:
            res = call_anthropic_rest(
                api_key=api_key,
                model=(body.get("model") or "claude-haiku-5-5").strip(),
                messages=body.get("messages") or [],
                system_instruction=body.get("system"),
                temperature=float(body.get("temperature", 0.7)),
                max_tokens=int(body.get("max_tokens", 2048)),
                web_search_enabled=bool(body.get("webSearchEnabled", False)),
            )
            self.send_json(HTTPStatus.OK, res)
        except UpstreamAPIError as exc:
            payload = {"error": str(exc)}
            if exc.retry_after_sec is not None:
                payload["retryAfterSec"] = exc.retry_after_sec
            self.send_json(exc.status_code, payload)

    def _handle_openai_compat(self, body: dict) -> None:
        try:
            api_key, auth_src, auth_rec = self._resolve_execution_auth(
                body.get("apiKey") or "",
                provider="groq",
                trial_token=body.get("trialToken") or "",
            )
        except UpstreamAPIError as exc:
            self.send_json(exc.status_code, {"error": str(exc)})
            return

        if not api_key:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Please enter your Groq/OpenAI-compatible API key."})
            return

        try:
            res = call_openai_compat_rest(
                api_key=api_key,
                endpoint_url=(body.get("endpointUrl") or "https://api.groq.com/openai/v1/chat/completions").strip(),
                model=(body.get("model") or "llama-3.3-70b-versatile").strip(),
                messages=body.get("messages") or [],
                temperature=float(body.get("temperature", 0.9)),
                max_tokens=int(body.get("maxTokens", 2048)),
                json_mode=bool(body.get("jsonMode", False)),
                provider=(body.get("provider") or "compatible").strip().lower(),
                web_search_enabled=bool(body.get("webSearchEnabled", False)),
            )
            if auth_src == "trial" and auth_rec:
                res["trial"] = auth_rec
            res["authSource"] = auth_src
            self.send_json(HTTPStatus.OK, res)
        except UpstreamAPIError as exc:
            if auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            payload = {"error": str(exc)}
            if exc.retry_after_sec is not None:
                payload["retryAfterSec"] = exc.retry_after_sec
            self.send_json(exc.status_code, payload)
        except Exception as exc:
            if auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(exc)})

    def _handle_generate(self, body: dict) -> None:
        try:
            api_key, auth_src, auth_rec = self._resolve_execution_auth(
                body.get("apiKey") or "",
                provider="gemini",
                trial_token=body.get("trialToken") or "",
            )
        except UpstreamAPIError as exc:
            self.send_json(exc.status_code, {"error": str(exc)})
            return

        if not api_key:
            self.send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Add your Gemini API key or switch to In-Browser AI."},
            )
            return

        if auth_src == "server_demo":
            retry = check_ip_rate_limit(self._client_ip(), config.SERVER_KEY_RPM_LIMIT, bucket="server_key")
            if retry:
                self.send_json(
                    HTTPStatus.TOO_MANY_REQUESTS,
                    {"error": "Shared server rate limit reached. Add your own key or retry shortly.", "retryAfterSec": retry},
                )
                return

        try:
            res = call_gemini_rest(
                api_key=api_key,
                model=(body.get("model") or "gemini-2.5-flash-lite").strip(),
                contents=body.get("contents") or [],
                system_instruction=body.get("systemInstruction"),
                temperature=float(body.get("temperature", 0.95)),
                max_output_tokens=int(body.get("maxOutputTokens", 4096)),
                response_mime_type=body.get("responseMimeType"),
                use_google_search=bool(body.get("useGoogleSearch", False)),
            )
            if auth_src == "trial" and auth_rec:
                res["trial"] = auth_rec
            res["authSource"] = auth_src
            self.send_json(HTTPStatus.OK, res)
        except UpstreamAPIError as exc:
            if auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            payload = {"error": str(exc)}
            if exc.retry_after_sec is not None:
                payload["retryAfterSec"] = exc.retry_after_sec
            self.send_json(exc.status_code, payload)
        except Exception as exc:
            if auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(exc)})

    def do_DELETE(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/api/runs/"):
            safe_id = "".join(c for c in path[len("/api/runs/") :].strip("/") if c.isalnum() or c in "-_")
            owner_tok = self._resolve_runs_owner_token()
            if owner_tok:
                deleted = billing.delete_user_run(owner_tok, safe_id)
                self.send_json(HTTPStatus.OK, {"deleted": deleted})
                return
            if not config.ALLOW_SERVER_RUNS:
                self.send_json(HTTPStatus.FORBIDDEN, {"error": "Shared server run storage is disabled in public mode."})
                return
            target = config.RUNS_DIR / f"{safe_id}.json"
            if target.exists():
                target.unlink()
            self.send_json(HTTPStatus.OK, {"deleted": True})
            return
        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint"})


def run_server() -> None:
    billing.init_billing_db()
    if config.IS_PUBLIC_BIND and config.ALLOW_SERVER_KEY and config.DEFAULT_API_KEY:
        config.logger.warning("SECURITY WARNING: ALLOW_SERVER_KEY is enabled on a public bind!")

    server = ThreadingHTTPServer((config.DEFAULT_HOST, config.DEFAULT_PORT), CouncilHandler)
    print(f"Council Lab running at http://{config.DEFAULT_HOST}:{config.DEFAULT_PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
