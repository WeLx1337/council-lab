"""HTTP request handler and route dispatch for Council Lab."""

from __future__ import annotations

import gzip
import http.cookies
import json
import mimetypes
import secrets
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend import billing, config
from backend.llm_proxy import call_gemini_rest, call_openai_compat_rest
from backend.security import (
    UpstreamAPIError,
    check_ip_rate_limit,
    is_admin_authorized,
    is_safe_http_url,
    resolve_client_ip,
    verify_lemonsqueezy_signature,
    verify_stripe_signature,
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
    "https://api.openai.com https://openrouter.ai https://api.together.xyz "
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


def _infer_pack_details(meta: dict, product_hint: str = "", amount_cents: int = 0) -> tuple[str, int, bool]:
    """Resolve (plan_name, credits_to_add, is_whitelabel) from webhook metadata/amount."""
    hint = f"{product_hint} {meta.get('plan', '')} {meta.get('tier', '')}".lower()
    raw_credits = meta.get("credits")
    if raw_credits is not None:
        try:
            c_val = max(1, int(raw_credits))
            is_wl = c_val >= config.FOUNDER_PACK_CREDITS or "founder" in hint or "whitelabel" in hint
            return ("founder_pack" if is_wl else "starter_pack"), c_val, is_wl
        except (TypeError, ValueError):
            pass
    if "founder" in hint or "100" in hint or amount_cents >= 2000:
        return "founder_pack", config.FOUNDER_PACK_CREDITS, True
    return "starter_pack", config.STARTER_PACK_CREDITS, False


def process_billing_webhook(evt: dict) -> None:
    """Apply Stripe or LemonSqueezy one-time credit pack purchases and lifecycle events."""
    evt_type = evt.get("type") or evt.get("meta", {}).get("event_name") or ""
    if evt_type == "checkout.session.completed":
        obj = evt.get("data", {}).get("object") or {}
        email = obj.get("customer_email") or (obj.get("customer_details") or {}).get("email")
        meta = obj.get("metadata") or {}
        amount = int(obj.get("amount_total") or 0)
        plan, credits, is_wl = _infer_pack_details(meta, amount_cents=amount)
        billing.upsert_subscriber(
            email=email,
            plan=plan,
            status="active",
            add_credits=credits,
            is_whitelabel=is_wl,
            external_id=obj.get("subscription") or obj.get("payment_intent") or obj.get("id"),
        )
    elif evt_type in ("customer.subscription.created", "customer.subscription.updated"):
        obj = evt.get("data", {}).get("object") or {}
        email = obj.get("customer_email") or (obj.get("customer_details") or {}).get("email")
        sub_status = obj.get("status", "active")
        active_status = "active" if sub_status in ("active", "trialing", "paid", None) else "canceled"
        meta = obj.get("metadata") or {}
        plan, credits, is_wl = _infer_pack_details(meta)
        billing.upsert_subscriber(
            email=email,
            plan=plan,
            status=active_status,
            add_credits=credits if evt_type == "customer.subscription.created" else None,
            is_whitelabel=is_wl if evt_type == "customer.subscription.created" else None,
            external_id=obj.get("subscription") or obj.get("id"),
        )
    elif evt_type == "invoice.paid":
        obj = evt.get("data", {}).get("object") or {}
        billing.upsert_subscriber(
            email=obj.get("customer_email"),
            status="active",
            add_credits=config.STARTER_PACK_CREDITS,
            external_id=obj.get("subscription"),
        )
    elif evt_type == "customer.subscription.deleted":
        obj = evt.get("data", {}).get("object") or {}
        billing.cancel_subscriber(external_id=obj.get("id"), email=obj.get("customer_email"))
    elif evt_type == "order_created":
        attrs = evt.get("data", {}).get("attributes") or {}
        custom_data = evt.get("meta", {}).get("custom_data") or {}
        first_item = attrs.get("first_order_item") or {}
        hint = f"{first_item.get('product_name', '')} {first_item.get('variant_name', '')}"
        total_cents = int(attrs.get("total") or 0)
        plan, credits, is_wl = _infer_pack_details(custom_data, product_hint=hint, amount_cents=total_cents)
        billing.upsert_subscriber(
            email=attrs.get("user_email"),
            plan=plan,
            status="active",
            add_credits=credits,
            is_whitelabel=is_wl,
            external_id=str(evt.get("data", {}).get("id") or ""),
        )
    elif evt_type in ("subscription_created", "subscription_updated", "subscription_resumed"):
        attrs = evt.get("data", {}).get("attributes") or {}
        sub_status = attrs.get("status", "active")
        custom_data = evt.get("meta", {}).get("custom_data") or {}
        plan, credits, is_wl = _infer_pack_details(custom_data, product_hint=attrs.get("variant_name", ""))
        billing.upsert_subscriber(
            email=attrs.get("user_email"),
            plan=plan,
            status="active" if sub_status in ("active", "on_trial") else "canceled",
            add_credits=credits if evt_type == "subscription_created" else None,
            is_whitelabel=is_wl if evt_type == "subscription_created" else None,
            external_id=str(evt.get("data", {}).get("id") or ""),
        )
    elif evt_type in ("subscription_payment_success",):
        attrs = evt.get("data", {}).get("attributes") or {}
        billing.upsert_subscriber(
            email=attrs.get("user_email"),
            status="active",
            add_credits=config.STARTER_PACK_CREDITS,
            external_id=str(attrs.get("subscription_id") or evt.get("data", {}).get("id") or ""),
        )
    elif evt_type in ("subscription_cancelled", "subscription_expired"):
        attrs = evt.get("data", {}).get("attributes") or {}
        billing.cancel_subscriber(
            external_id=str(evt.get("data", {}).get("id") or ""),
            email=attrs.get("user_email"),
        )


def check_pro_access(body: dict, headers, sub_record: dict | None) -> bool:  # noqa: ANN001
    """Enforce Pro Pack & Arena gating server-side when REQUIRE_PRO_LICENSE=true."""
    if not config.REQUIRE_PRO_LICENSE:
        return True
    feature = str(body.get("feature") or "").strip().lower()
    template_id = str(body.get("templateId") or "").strip().lower()
    is_pro_request = feature in ("pro_pack", "arena") or template_id in config.PRO_TEMPLATE_IDS
    if not is_pro_request:
        return True
    if sub_record and sub_record.get("status") == "active":
        return True
    lic_key = (body.get("licenseKey") or headers.get("X-Pro-License") or "").strip()
    if not lic_key:
        return False
    if lic_key in config.PRO_LICENSE_KEYS:
        return True
    return billing.is_license_cached(lic_key)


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
        """Resolve a verified subscriber or trial token for cloud-synced history."""
        sub_tok = (self.headers.get("X-Subscription-Token") or "").strip()
        if sub_tok and billing.get_subscriber(token=sub_tok):
            return sub_tok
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
        sub_token: str,
        provider: str = "gemini",
        *,
        trial_token: str = "",
        reserve_credit: bool = True,
    ) -> tuple[str, str, dict | None]:
        """Return (api_key, auth_source, auth_record) with atomic credit/trial deduction."""
        user_key = (user_supplied_key or "").strip()
        if user_key:
            return user_key, "byok", None

        tok = (sub_token or "").strip() or (self.headers.get("X-Subscription-Token") or "").strip()
        if tok:
            if reserve_credit:
                sub, status_msg = billing.reserve_subscriber_credit(tok)
                if status_msg == "quota_exceeded" and sub:
                    raise UpstreamAPIError(
                        "Credit balance is 0. Top up a Credit Pack or add your own API key (BYOK).",
                        status_code=402,
                    )
                if status_msg != "ok" or not sub:
                    raise UpstreamAPIError("Invalid or inactive credit pack token.", status_code=401)
            else:
                sub = billing.get_subscriber(token=tok)
                if not sub or sub["status"] != "active":
                    raise UpstreamAPIError("Invalid or inactive credit pack token.", status_code=401)
                if sub["remaining"] <= 0:
                    raise UpstreamAPIError(
                        "Credit balance is 0. Top up a Credit Pack or add your own API key (BYOK).",
                        status_code=402,
                    )

            owner_key = config.OWNER_PAID_GROQ_KEY if provider == "groq" else config.OWNER_PAID_GEMINI_KEY
            if not owner_key:
                if reserve_credit:
                    billing.refund_subscriber_credit(tok)
                raise UpstreamAPIError("Owner server key is not configured for this provider yet.", status_code=503)
            return owner_key, "subscriber", sub

        t_tok = self._get_trial_token(trial_token)
        if t_tok and config.ALLOW_GUEST_TRIAL:
            owner_key = config.OWNER_PAID_GROQ_KEY if provider == "groq" else (config.OWNER_PAID_GEMINI_KEY or config.DEFAULT_API_KEY)
            if not owner_key:
                raise UpstreamAPIError("Server key is not configured for free quick sessions.", status_code=503)
            trial_rec, t_status = billing.reserve_trial_call(t_tok)
            if t_status == "no_calls_left":
                raise UpstreamAPIError(
                    "Current free session call budget finished. Start your next free session or add your own API key.",
                    status_code=402,
                )
            if t_status != "ok" or not trial_rec:
                raise UpstreamAPIError("Invalid or expired free trial session token.", status_code=401)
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
                    "secondaryPacksEnabled": True,
                    "serverRunsEnabled": config.ALLOW_SERVER_RUNS,
                    "proGateEnabled": config.REQUIRE_PRO_LICENSE,
                    "starterPackCredits": config.STARTER_PACK_CREDITS,
                    "founderPackCredits": config.FOUNDER_PACK_CREDITS,
                    "starterPackUrl": config.STARTER_PACK_URL,
                    "founderPackUrl": config.FOUNDER_PACK_URL,
                    "subscriptionCheckoutUrl": config.SUBSCRIPTION_CHECKOUT_URL,
                    "subscriptionMonthlyQuota": config.STARTER_PACK_CREDITS,
                    "allowDemoSubscribe": config.ALLOW_DEMO_SUBSCRIBE,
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

        if path == "/api/subscription/status":
            qs = urllib.parse.parse_qs(parsed.query)
            tok = (qs.get("token", [""])[0] or "").strip() or (self.headers.get("X-Subscription-Token") or "").strip()
            sub = billing.get_subscriber(token=tok) if tok else None
            if not sub:
                self.send_json(
                    HTTPStatus.OK,
                    {
                        "active": False,
                        "creditsBalance": 0,
                        "remaining": 0,
                        "isWhitelabel": False,
                        "checkoutUrl": config.SUBSCRIPTION_CHECKOUT_URL,
                        "starterPackUrl": config.STARTER_PACK_URL,
                        "founderPackUrl": config.FOUNDER_PACK_URL,
                        "monthlyQuota": config.STARTER_PACK_CREDITS,
                        "allowDemoSubscribe": config.ALLOW_DEMO_SUBSCRIBE,
                    },
                )
                return
            self.send_json(
                HTTPStatus.OK,
                {
                    "active": sub["status"] == "active",
                    "status": sub["status"],
                    "plan": sub["plan"],
                    "used": sub["used_this_period"],
                    "quota": sub["monthly_quota"],
                    "creditsBalance": sub["creditsBalance"],
                    "remaining": sub["remaining"],
                    "isWhitelabel": sub["isWhitelabel"],
                    "checkoutUrl": config.SUBSCRIPTION_CHECKOUT_URL,
                    "starterPackUrl": config.STARTER_PACK_URL,
                    "founderPackUrl": config.FOUNDER_PACK_URL,
                },
            )
            return

        if path == "/api/models":
            qs = urllib.parse.parse_qs(parsed.query)
            api_key, _ = self._resolve_gemini_key(qs.get("apiKey", [""])[0])
            default_models = [{"id": m, "label": l} for m, l in config.CURATED_FREE_PRO_MODELS]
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
                models = [{"id": mid, "label": lbl} for mid, lbl in config.CURATED_FREE_PRO_MODELS if mid in available]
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

        if path == "/api/webhooks/billing":
            self._handle_webhook(raw_bytes)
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

        if path == "/api/subscription/demo-activate":
            self._handle_demo_activate()
            return

        if path == "/api/trial/start-session":
            self._handle_trial_start_session(body)
            return

        if path == "/api/subscription/lookup":
            self._handle_subscription_lookup(body)
            return

        if path == "/api/admin/subscribers":
            if not is_admin_authorized(self.headers):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid admin secret."})
                return
            sub = billing.upsert_subscriber(
                email=body.get("email"),
                plan=body.get("plan") or "starter_pack",
                status=body.get("status") or "active",
                monthly_quota=int(body.get("monthlyQuota") or config.STARTER_PACK_CREDITS),
                add_credits=int(body["addCredits"]) if body.get("addCredits") is not None else None,
                set_credits=int(body["setCredits"]) if body.get("setCredits") is not None else None,
                is_whitelabel=bool(body["isWhitelabel"]) if "isWhitelabel" in body else None,
                external_id=body.get("externalId"),
            )
            self.send_json(HTTPStatus.OK, {"ok": True, "subscriber": sub})
            return

        if path == "/api/verify-license":
            self._handle_verify_license(body)
            return

        if path == "/api/test-key":
            self._handle_test_key(body)
            return

        if path == "/api/openai-compat":
            self._handle_openai_compat(body)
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

    def _handle_webhook(self, raw_bytes: bytes) -> None:
        stripe_sig = self.headers.get("Stripe-Signature", "")
        ls_sig = self.headers.get("X-Signature", "")
        verified = False
        if config.STRIPE_WEBHOOK_SECRET and verify_stripe_signature(raw_bytes, stripe_sig, config.STRIPE_WEBHOOK_SECRET):
            verified = True
        elif config.LEMONSQUEEZY_WEBHOOK_SECRET and verify_lemonsqueezy_signature(raw_bytes, ls_sig, config.LEMONSQUEEZY_WEBHOOK_SECRET):
            verified = True
        if not verified:
            self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid webhook signature."})
            return
        try:
            evt = json.loads(raw_bytes.decode("utf-8"))
            process_billing_webhook(evt)
            self.send_json(HTTPStatus.OK, {"received": True})
        except Exception as exc:
            config.logger.exception("Webhook processing failure")
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": f"Webhook parse error: {exc}"})

    def _handle_trial_start_session(self, body: dict) -> None:
        has_trial_key = bool(config.OWNER_PAID_GEMINI_KEY or config.DEFAULT_API_KEY)
        if not config.ALLOW_GUEST_TRIAL or not has_trial_key:
            self.send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Free quick server trial is unavailable on this deployment."})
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
                    "error": "Your 2 free server sessions are used up. Top up a Credit Pack or add your own free API key (BYOK).",
                    "trial": trial_rec,
                },
                extra_headers=cookie_headers,
            )
            return
        billing.increment_metric("debates_started")
        self.send_json(HTTPStatus.OK, {"ok": True, "trial": trial_rec}, extra_headers=cookie_headers)

    def _handle_demo_activate(self) -> None:
        if not config.ALLOW_DEMO_SUBSCRIBE:
            self.send_json(HTTPStatus.FORBIDDEN, {"error": "Demo credit pack is disabled on this deployment."})
            return
        retry = check_ip_rate_limit(self._client_ip(), config.DEMO_RPM_LIMIT, bucket="demo_activate")
        if retry:
            self.send_json(
                HTTPStatus.TOO_MANY_REQUESTS,
                {"ok": False, "error": f"Too many demo requests. Retry in {retry}s.", "retryAfterSec": retry},
            )
            return
        unique_email = f"demo_{secrets.token_hex(6)}@demo.local"
        sub = billing.upsert_subscriber(
            email=unique_email,
            plan="starter_pack",
            status="active",
            add_credits=config.STARTER_PACK_CREDITS,
            is_whitelabel=False,
        )
        billing.increment_metric("demo_subscribed")
        self.send_json(HTTPStatus.OK, {"ok": True, "token": sub["token"], "subscriber": sub})

    def _handle_subscription_lookup(self, body: dict) -> None:
        tok = (body.get("token") or "").strip()
        email = (body.get("email") or "").strip()
        if email and not tok:
            if not is_admin_authorized(self.headers):
                self.send_json(
                    HTTPStatus.FORBIDDEN,
                    {"ok": False, "error": "Please enter your Access Token (sub_...). Email lookup requires admin authorization."},
                )
                return
            sub = billing.get_subscriber(email=email)
        else:
            if not tok:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Please enter your Access Token (sub_...)."})
                return
            sub = billing.get_subscriber(token=tok)

        if not sub or sub["status"] != "active":
            self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "No active credit pack found for that token."})
            return
        self.send_json(HTTPStatus.OK, {"ok": True, "token": sub["token"], "subscriber": sub})

    def _handle_verify_license(self, body: dict) -> None:
        lic_key = (body.get("licenseKey") or "").strip()
        if not config.REQUIRE_PRO_LICENSE:
            self.send_json(HTTPStatus.OK, {"valid": True, "tier": "pro", "isWhitelabel": True, "message": "Open Preview mode active."})
            return
        if not lic_key:
            self.send_json(HTTPStatus.BAD_REQUEST, {"valid": False, "error": "Please enter a Pro license key."})
            return
        if lic_key in config.PRO_LICENSE_KEYS or billing.is_license_cached(lic_key):
            self.send_json(HTTPStatus.OK, {"valid": True, "tier": "pro", "isWhitelabel": True, "message": "Pro license activated."})
            return
        if config.LEMONSQUEEZY_VALIDATE:
            try:
                form = urllib.parse.urlencode({"license_key": lic_key}).encode("utf-8")
                req = urllib.request.Request(
                    "https://api.lemonsqueezy.com/v1/licenses/validate",
                    data=form,
                    method="POST",
                    headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
                )
                with urllib.request.urlopen(req, timeout=12) as resp:
                    ls_data = json.loads(resp.read().decode("utf-8"))
                if ls_data.get("valid"):
                    billing.cache_validated_license(lic_key, source="lemonsqueezy")
                    self.send_json(HTTPStatus.OK, {"valid": True, "tier": "pro", "isWhitelabel": True, "message": "LemonSqueezy Pro license activated."})
                    return
            except Exception as exc:
                self.send_json(HTTPStatus.BAD_GATEWAY, {"valid": False, "error": f"License check failed: {exc}"})
                return
        self.send_json(HTTPStatus.FORBIDDEN, {"valid": False, "error": "Invalid license key."})

    def _handle_test_key(self, body: dict) -> None:
        provider = (body.get("provider") or "gemini").strip().lower()
        if provider == "groq":
            api_key = (body.get("apiKey") or "").strip()
            if not api_key:
                self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Please enter your Groq/OpenAI-compatible API key first."})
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

    def _handle_openai_compat(self, body: dict) -> None:
        try:
            api_key, auth_src, auth_rec = self._resolve_execution_auth(
                body.get("apiKey") or "",
                body.get("subscriptionToken") or "",
                provider="groq",
                trial_token=body.get("trialToken") or "",
                reserve_credit=True,
            )
        except UpstreamAPIError as exc:
            self.send_json(exc.status_code, {"error": str(exc)})
            return

        if not api_key:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Please enter your Groq key or activate a Credit Pack."})
            return

        if not check_pro_access(body, self.headers, auth_rec if auth_src == "subscriber" else None):
            if auth_src == "subscriber" and auth_rec:
                billing.refund_subscriber_credit(auth_rec["token"])
            elif auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            self.send_json(HTTPStatus.FORBIDDEN, {"error": "This feature requires a Credit Pack or Pro license."})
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
            )
            if auth_src == "subscriber" and auth_rec:
                res["subscription"] = {
                    "creditsBalance": auth_rec["creditsBalance"],
                    "remaining": auth_rec["remaining"],
                    "quota": auth_rec["monthly_quota"],
                    "used": auth_rec["used_this_period"],
                    "isWhitelabel": auth_rec["isWhitelabel"],
                }
            elif auth_src == "trial" and auth_rec:
                res["trial"] = auth_rec
            res["authSource"] = auth_src
            self.send_json(HTTPStatus.OK, res)
        except UpstreamAPIError as exc:
            if auth_src == "subscriber" and auth_rec:
                billing.refund_subscriber_credit(auth_rec["token"])
            elif auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            payload = {"error": str(exc)}
            if exc.retry_after_sec is not None:
                payload["retryAfterSec"] = exc.retry_after_sec
            self.send_json(exc.status_code, payload)
        except Exception as exc:
            if auth_src == "subscriber" and auth_rec:
                billing.refund_subscriber_credit(auth_rec["token"])
            elif auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(exc)})

    def _handle_generate(self, body: dict) -> None:
        try:
            api_key, auth_src, auth_rec = self._resolve_execution_auth(
                body.get("apiKey") or "",
                body.get("subscriptionToken") or "",
                provider="gemini",
                trial_token=body.get("trialToken") or "",
                reserve_credit=True,
            )
        except UpstreamAPIError as exc:
            self.send_json(exc.status_code, {"error": str(exc)})
            return

        if not api_key:
            self.send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Free trial sessions used up. Top up a Credit Pack or add your own free API key (BYOK)."},
            )
            return

        if not check_pro_access(body, self.headers, auth_rec if auth_src == "subscriber" else None):
            if auth_src == "subscriber" and auth_rec:
                billing.refund_subscriber_credit(auth_rec["token"])
            elif auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            self.send_json(HTTPStatus.FORBIDDEN, {"error": "This feature requires a Credit Pack or Pro license."})
            return

        if auth_src == "server_demo":
            retry = check_ip_rate_limit(self._client_ip(), config.SERVER_KEY_RPM_LIMIT, bucket="server_key")
            if retry:
                self.send_json(
                    HTTPStatus.TOO_MANY_REQUESTS,
                    {"error": "Shared server demo rate limit reached. Get a Credit Pack, add your own key, or retry shortly.", "retryAfterSec": retry},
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
            )
            if auth_src == "subscriber" and auth_rec:
                res["subscription"] = {
                    "creditsBalance": auth_rec["creditsBalance"],
                    "remaining": auth_rec["remaining"],
                    "quota": auth_rec["monthly_quota"],
                    "used": auth_rec["used_this_period"],
                    "isWhitelabel": auth_rec["isWhitelabel"],
                }
            elif auth_src == "trial" and auth_rec:
                res["trial"] = auth_rec
            res["authSource"] = auth_src
            self.send_json(HTTPStatus.OK, res)
        except UpstreamAPIError as exc:
            if auth_src == "subscriber" and auth_rec:
                billing.refund_subscriber_credit(auth_rec["token"])
            elif auth_src == "trial" and auth_rec:
                billing.refund_trial_call(auth_rec["trialToken"])
            payload = {"error": str(exc)}
            if exc.retry_after_sec is not None:
                payload["retryAfterSec"] = exc.retry_after_sec
            self.send_json(exc.status_code, payload)
        except Exception as exc:
            if auth_src == "subscriber" and auth_rec:
                billing.refund_subscriber_credit(auth_rec["token"])
            elif auth_src == "trial" and auth_rec:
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
    if config.IS_PUBLIC_BIND and config.ALLOW_DEMO_SUBSCRIBE:
        config.logger.warning("SECURITY WARNING: ALLOW_DEMO_SUBSCRIBE is enabled on a public bind!")
    if config.IS_PUBLIC_BIND and config.ALLOW_SERVER_KEY and config.DEFAULT_API_KEY:
        config.logger.warning("SECURITY WARNING: ALLOW_SERVER_KEY is enabled on a public bind!")

    server = ThreadingHTTPServer((config.DEFAULT_HOST, config.DEFAULT_PORT), CouncilHandler)
    print(f"Council Lab running at http://{config.DEFAULT_HOST}:{config.DEFAULT_PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
