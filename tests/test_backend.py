"""Comprehensive unit & HTTP integration tests for Council Lab."""

from __future__ import annotations

import email.parser
import gzip
import io
import json
import socket
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import MagicMock, patch

from backend import billing, config, security
from backend.handler import CouncilHandler
from backend.llm_proxy import (
    call_anthropic_rest,
    call_gemini_rest,
    call_openai_compat_rest,
    extract_gemini_grounding_sources,
)


class _FakeRequest:
    def settimeout(self, _timeout: float) -> None:
        pass


def invoke_handler(method: str, path: str, body: dict | str | None = None, headers: dict | None = None) -> tuple[int, dict[str, str], bytes]:
    """Invoke CouncilHandler directly in-memory without binding a TCP port."""
    raw_body = b""
    hdr_map = {k.lower(): str(v) for k, v in (headers or {}).items()}
    if isinstance(body, dict):
        raw_body = json.dumps(body).encode("utf-8")
        hdr_map.setdefault("content-type", "application/json")
        hdr_map.setdefault("content-length", str(len(raw_body)))
    elif isinstance(body, str):
        raw_body = body.encode("utf-8")
        hdr_map.setdefault("content-length", str(len(raw_body)))

    req_lines = [f"{method} {path} HTTP/1.1", "Host: 127.0.0.1"]
    for k, v in hdr_map.items():
        req_lines.append(f"{k}: {v}")
    raw_req = ("\r\n".join(req_lines) + "\r\n\r\n").encode("utf-8") + raw_body

    rfile = io.BytesIO(raw_req)
    wfile = io.BytesIO()

    class _TestableHandler(CouncilHandler):
        def __init__(self) -> None:
            self.request = _FakeRequest()
            self.client_address = ("203.0.113.10", 54321)
            self.server = None
            self.rfile = rfile
            self.wfile = wfile
            self.raw_requestline = self.rfile.readline(65537)
            self.error_code = None
            self.error_message = None
            self.parse_request()
            method_fn = getattr(self, f"do_{self.command}")
            method_fn()

    _TestableHandler()
    raw_resp = wfile.getvalue()
    head_bytes, resp_body = raw_resp.split(b"\r\n\r\n", 1)
    head_lines = head_bytes.decode("iso-8859-1").split("\r\n")
    status_code = int(head_lines[0].split(" ", 2)[1])
    parsed_hdrs = email.parser.Parser().parsestr("\r\n".join(head_lines[1:]))
    resp_headers = {k.lower(): v for k, v in parsed_hdrs.items()}
    return status_code, resp_headers, resp_body


class SecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp_dir.name) / "test_billing.db"
        billing.init_billing_db(self.db_path)
        security.reset_rate_limits()

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def test_ssrf_blocks_schemes_hosts_and_private_ips(self) -> None:
        with self.assertRaises(security.UpstreamAPIError):
            security.validate_openai_endpoint("http://api.groq.com/v1/chat/completions")
        with self.assertRaises(security.UpstreamAPIError):
            security.validate_openai_endpoint("https://evil.example.com/v1/chat")
        with self.assertRaises(security.UpstreamAPIError):
            security.validate_openai_endpoint("https://user:pass@api.groq.com/v1")

        fake_v4 = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with patch("socket.getaddrinfo", return_value=fake_v4):
            with self.assertRaises(security.UpstreamAPIError):
                security.validate_openai_endpoint("https://api.groq.com/openai/v1/chat/completions")

        fake_v6 = [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", 443, 0, 0))]
        with patch("socket.getaddrinfo", return_value=fake_v6):
            with self.assertRaises(security.UpstreamAPIError):
                security.validate_openai_endpoint("https://api.groq.com/openai/v1/chat/completions")

        fake_public = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("104.18.10.20", 443))]
        with patch("socket.getaddrinfo", return_value=fake_public):
            url = security.validate_openai_endpoint("https://api.groq.com/openai/v1/chat/completions")
            self.assertEqual(url, "https://api.groq.com/openai/v1/chat/completions")

    def test_redirect_handler_blocks_redirects(self) -> None:
        handler = security.NoRedirectHandler()
        with self.assertRaises(security.UpstreamAPIError):
            handler.redirect_request(None, None, 302, "Found", {}, "http://169.254.169.254/")

    def test_client_ip_ignores_xff_unless_trusted(self) -> None:
        headers = {"X-Forwarded-For": "9.9.9.9"}
        with patch.object(config, "TRUST_PROXY_HEADERS", False):
            self.assertEqual(security.resolve_client_ip(headers, "203.0.113.5"), "203.0.113.5")
        with patch.object(config, "TRUST_PROXY_HEADERS", True):
            self.assertEqual(security.resolve_client_ip(headers, "203.0.113.5"), "9.9.9.9")


class GeminiGroundingTests(unittest.TestCase):
    def test_search_is_opt_in_and_grounding_sources_are_extracted(self) -> None:
        response_data = {
            "candidates": [{
                "content": {"parts": [{"text": "Answer"}]},
                "groundingMetadata": {"groundingChunks": [
                    {"web": {"title": "Source", "uri": "https://example.com/article"}},
                    {"web": {"title": "Unsafe", "uri": "javascript:alert(1)"}},
                    {"web": {"title": "Duplicate", "uri": "https://example.com/article"}},
                ]},
            }],
        }

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return json.dumps(response_data).encode("utf-8")

        with patch("backend.llm_proxy.urllib.request.urlopen", return_value=FakeResponse()) as urlopen:
            result = call_gemini_rest(
                api_key="test-key",
                model="gemini-2.5-flash-lite",
                contents=[],
                system_instruction="Answer the question.",
                use_google_search=True,
                budget_sec=5,
            )

        sent_payload = json.loads(urlopen.call_args.args[0].data)
        self.assertEqual(sent_payload["tools"], [{"google_search": {}}])
        self.assertIn("Use Google Search", sent_payload["systemInstruction"]["parts"][0]["text"])
        self.assertEqual(result["groundingSources"], [{
            "title": "Source",
            "url": "https://example.com/article",
        }])
        self.assertEqual(
            extract_gemini_grounding_sources({"candidates": response_data["candidates"]}),
            result["groundingSources"],
        )

    def test_deprecated_gemini_2_0_flash_removed_and_primary_error_preserved(self) -> None:
        self.assertNotIn("gemini-2.0-flash", config.FALLBACK_MODELS)
        for rel in ("static/aiEngine.js", "static/state.js", "functions/api/[[path]].js"):
            txt = (Path(__file__).resolve().parent.parent / rel).read_text(encoding="utf-8")
            self.assertNotIn("gemini-2.0-flash", txt, f"Deprecated model ID in {rel}")

        def fake_urlopen(req, timeout=25.0):
            model = req.full_url.split("/models/")[1].split(":")[0]
            if model == "gemini-3.1-flash-lite":
                raise urllib.error.HTTPError(
                    req.full_url,
                    429,
                    "Too Many Requests",
                    {},
                    io.BytesIO(b'{"error":{"message":"Quota exceeded for gemini-3.1-flash-lite"}}'),
                )
            raise urllib.error.HTTPError(
                req.full_url,
                429,
                "Too Many Requests",
                {},
                io.BytesIO(f'{{"error":{{"message":"Quota exceeded for {model}"}}}}'.encode("utf-8")),
            )

        with patch("backend.llm_proxy.urllib.request.urlopen", side_effect=fake_urlopen):
            with self.assertRaises(security.UpstreamAPIError) as ctx:
                call_gemini_rest(
                    api_key="test-key",
                    model="gemini-3.1-flash-lite",
                    contents=[{"role": "user", "parts": [{"text": "Hi"}]}],
                    budget_sec=10,
                )
        self.assertIn("gemini-3.1-flash-lite", str(ctx.exception))


class HTTPIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp_dir.name) / "http_billing.db"
        self.db_patch = patch.object(config, "BILLING_DB_PATH", self.db_path)
        self.db_patch.start()
        billing.init_billing_db(self.db_path)
        security.reset_rate_limits()

    def tearDown(self) -> None:
        self.db_patch.stop()
        self.tmp_dir.cleanup()

    def test_generate_route_forwards_optional_google_search(self) -> None:
        sources = [{"title": "Source", "url": "https://example.com"}]
        with patch("backend.handler.call_gemini_rest", return_value={
            "text": "Answer",
            "model": "gemini-2.5-flash-lite",
            "latencyMs": 1,
            "groundingSources": sources,
        }) as call_gemini:
            status, _, raw = invoke_handler("POST", "/api/generate", {
                "apiKey": "test-key",
                "contents": [],
                "useGoogleSearch": True,
            })

        self.assertEqual(status, 200)
        call_gemini.assert_called_once()
        self.assertTrue(call_gemini.call_args.kwargs["use_google_search"])
        self.assertEqual(json.loads(raw)["groundingSources"], sources)

    def test_anthropic_and_openai_compatible_proxy_routes(self) -> None:
        anthropic_result = {"text": "OK", "model": "claude-haiku-5-5", "latencyMs": 1}
        with patch("backend.handler.call_anthropic_rest", return_value=anthropic_result) as call_anthropic:
            status, _, raw = invoke_handler("POST", "/api/anthropic", {
                "apiKey": "anthropic-test-key",
                "model": "claude-haiku-5-5",
                "messages": [{"role": "user", "content": "Reply OK"}],
                "system": "Be concise.",
                "max_tokens": 16,
                "webSearchEnabled": True,
            })
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw), anthropic_result)
        self.assertEqual(call_anthropic.call_args.kwargs["system_instruction"], "Be concise.")
        self.assertTrue(call_anthropic.call_args.kwargs["web_search_enabled"])

        with patch("backend.handler.call_openai_compat_rest", return_value={
            "text": "OK",
            "model": "gpt-4.1-mini",
            "latencyMs": 1,
        }) as call_compatible:
            status, _, raw = invoke_handler("POST", "/api/openai-compat", {
                "apiKey": "openai-test-key",
                "endpointUrl": "https://api.openai.com/v1/chat/completions",
                "model": "gpt-4.1-mini",
                "messages": [{"role": "user", "content": "Reply OK"}],
                "provider": "openai",
                "webSearchEnabled": True,
            })
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["text"], "OK")
        self.assertEqual(
            call_compatible.call_args.kwargs["endpoint_url"],
            "https://api.openai.com/v1/chat/completions",
        )
        self.assertEqual(call_compatible.call_args.kwargs["provider"], "openai")
        self.assertTrue(call_compatible.call_args.kwargs["web_search_enabled"])

    def test_provider_web_search_payloads(self) -> None:
        def capture_compatible_payload(provider: str, model: str, json_mode: bool = False) -> tuple[dict, str, dict]:
            response_data = {
                "model": model,
                "output": [{
                    "type": "message",
                    "content": [{"type": "output_text", "text": "Found it.", "annotations": [
                        {"type": "url_citation", "url": "https://example.com", "title": "Example"},
                    ]}],
                }],
            } if provider == "openai" else {
                "model": model,
                "choices": [{"message": {"content": "Found it."}}],
            }
            opener = MagicMock()
            opener.open.return_value.__enter__.return_value.read.return_value = json.dumps(response_data).encode()
            with patch("backend.llm_proxy.urllib.request.build_opener", return_value=opener), patch(
                "backend.llm_proxy.validate_openai_endpoint",
                return_value="https://provider.example/v1/chat/completions",
            ):
                result = call_openai_compat_rest(
                    api_key="test-key",
                    endpoint_url="https://provider.example/v1/chat/completions",
                    model=model,
                    messages=[{"role": "user", "content": "Find current information."}],
                    json_mode=json_mode,
                    provider=provider,
                    web_search_enabled=True,
                )
            request = opener.open.call_args.args[0]
            return json.loads(request.data), request.full_url, result

        openai_payload, openai_url, openai_result = capture_compatible_payload("openai", "gpt-4.1-mini", True)
        self.assertEqual(openai_url, "https://api.openai.com/v1/responses")
        self.assertEqual(openai_payload["tools"], [{"type": "web_search", "search_context_size": "low"}])
        self.assertEqual(openai_payload["text"]["format"]["type"], "json_object")
        self.assertEqual(openai_result["groundingSources"], [{"title": "Example", "url": "https://example.com"}])

        openrouter_payload, _, _ = capture_compatible_payload("openrouter", "openai/gpt-4.1-mini")
        self.assertEqual(openrouter_payload["tools"][0]["type"], "openrouter:web_search")

        groq_payload, _, _ = capture_compatible_payload("groq", "openai/gpt-oss-20b", True)
        self.assertEqual(groq_payload["tools"], [{"type": "browser_search"}])
        self.assertEqual(groq_payload["tool_choice"], "required")
        self.assertNotIn("response_format", groq_payload)
        with self.assertRaises(security.UpstreamAPIError):
            call_openai_compat_rest(
                api_key="test-key",
                endpoint_url="https://api.groq.com/openai/v1/chat/completions",
                model="llama-3.3-70b-versatile",
                messages=[],
                provider="groq",
                web_search_enabled=True,
            )

        anthropic_opener = MagicMock()
        anthropic_opener.open.return_value.__enter__.return_value.read.return_value = json.dumps({
            "model": "claude-haiku-5-5",
            "content": [{"type": "text", "text": "Found it.", "citations": [
                {"type": "web_search_result_location", "url": "https://example.com", "title": "Example"},
            ]}],
        }).encode()
        with patch("backend.llm_proxy.urllib.request.build_opener", return_value=anthropic_opener):
            anthropic_result = call_anthropic_rest(
                api_key="test-key",
                model="claude-haiku-5-5",
                messages=[{"role": "user", "content": "Find current information."}],
                system_instruction="Be concise.",
                web_search_enabled=True,
            )
        anthropic_payload = json.loads(anthropic_opener.open.call_args.args[0].data)
        self.assertEqual(anthropic_payload["tools"][0]["type"], "web_search_20250305")
        self.assertIn("Use web search", anthropic_payload["system"])
        self.assertEqual(anthropic_result["groundingSources"], [{"title": "Example", "url": "https://example.com"}])

    def test_guest_api_trials_are_disabled_by_default_and_hidden_from_ui(self) -> None:
        self.assertFalse(config.ALLOW_GUEST_TRIAL)
        root_dir = Path(__file__).resolve().parent.parent
        app_js = (root_dir / "static" / "app.js").read_text(encoding="utf-8")
        html = (root_dir / "static" / "index.html").read_text(encoding="utf-8")
        self.assertNotIn("/api/trial/", app_js)
        self.assertNotIn("Free Session", html)
        self.assertIn("webllmPerformanceWarning", html)
        self.assertIn("apiCostWarning", html)
        for provider in ("openai", "openrouter", "anthropic"):
            self.assertIn(f'value="{provider}"', html)

    def test_security_headers_csp_and_static_gzip(self) -> None:
        status, hdrs, raw = invoke_handler("GET", "/aiEngine.js", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(status, 200)
        self.assertIn("content-security-policy", hdrs)
        self.assertIn("https://api.anthropic.com", hdrs["content-security-policy"])
        self.assertEqual(hdrs.get("cache-control"), "no-cache")
        self.assertEqual(hdrs.get("content-encoding"), "gzip")
        decompressed = gzip.decompress(raw).decode("utf-8")
        self.assertIn("UnifiedAIEngine", decompressed)

    def test_metrics_requires_nonempty_admin_secret(self) -> None:
        with patch.object(config, "ADMIN_SECRET", ""):
            status, _, _ = invoke_handler("GET", "/api/metrics")
            self.assertEqual(status, 403)
        with patch.object(config, "ADMIN_SECRET", "topsecret"):
            status_bad, _, _ = invoke_handler("GET", "/api/metrics", headers={"X-Admin-Secret": "wrong"})
            self.assertEqual(status_bad, 401)
            status_ok, _, data = invoke_handler("GET", "/api/metrics", headers={"X-Admin-Secret": "topsecret"})
            self.assertEqual(status_ok, 200)
            self.assertIn("metrics", json.loads(data))

    def test_subscription_and_license_endpoints_are_removed(self) -> None:
        routes = (
            ("GET", "/api/subscription/status"),
            ("POST", "/api/subscription/lookup"),
            ("POST", "/api/subscription/demo-activate"),
            ("POST", "/api/admin/subscribers"),
            ("POST", "/api/webhooks/billing"),
            ("POST", "/api/verify-license"),
        )
        for method, path in routes:
            status, _, _ = invoke_handler(method, path, {} if method == "POST" else None)
            self.assertEqual(status, 404, path)

        status, _, data = invoke_handler("GET", "/api/config")
        self.assertEqual(status, 200)
        config_data = json.loads(data)
        self.assertNotIn("proGateEnabled", config_data)
        self.assertNotIn("subscriptionCheckoutUrl", config_data)

    def test_invalid_content_length_returns_400(self) -> None:
        s, _, _ = invoke_handler("POST", "/api/metrics", body="{}", headers={"Content-Length": "notanumber"})
        self.assertEqual(s, 400)

    def test_static_routes_html_ids_and_removed_legacy_modes(self) -> None:
        import re

        static_dir = config.STATIC_DIR
        html = (static_dir / "index.html").read_text(encoding="utf-8")
        html_ids = set(re.findall(r'id="([^"]+)"', html))
        self.assertNotIn("starterModeSelect", html_ids)
        self.assertNotIn("standard-gemini", html)

        dynamic_ids = {
            "btnClearShared",
            "btnClearSample",
            "btnInlineShareLink",
            "btnInlineExportPng",
            "followupForm",
            "followupInput",
            "followupTargetSelect",
            "followupChips",
            "followupTyping",
            "followupThread",
            "btnSendFollowup",
        }

        missing: list[tuple[str, str]] = []
        templates_txt = (static_dir / "templates.js").read_text(encoding="utf-8")
        render_txt = (static_dir / "render.js").read_text(encoding="utf-8")
        language_txt = (static_dir / "language.js").read_text(encoding="utf-8")
        self.assertNotIn("dialogue_illusion", templates_txt)
        self.assertNotIn("pro: true", templates_txt)
        self.assertNotIn("secondary: true", templates_txt)
        self.assertIn("const visibleTemplates = TEMPLATES;", render_txt)
        self.assertIn("navigator.languages", language_txt)
        self.assertLess(html.index('<script src="./language.js">'), html.index('<script type="module" src="./app.js'))
        for js_file in static_dir.glob("*.js"):
            txt = js_file.read_text(encoding="utf-8")
            self.assertNotIn("Dialogue Lab", txt, f"Found Dialogue Lab in {js_file.name}")
            for match in re.findall(r'\$\("([A-Za-z0-9_]+)"\)', txt):
                if match not in html_ids and match not in dynamic_ids:
                    missing.append((js_file.name, match))
        self.assertEqual(missing, [], f"Missing HTML IDs referenced in JS: {missing}")

        for route in ("/", "/index.html", "/styles.css", "/app.js", "/aiEngine.js", "/i18n.js", "/state.js", "/language.js", "/prompts.js", "/render.js", "/templates.js", "/shareCard.js", "/api/config", "/api/trial/status", "/health"):
            status, _, _ = invoke_handler("GET", route)
            self.assertEqual(status, 200, f"GET {route} failed with {status}")

        # Verify v3.0 branding and model IDs.
        self.assertIn("gemini-2.5-flash-lite", config.FALLBACK_MODELS)
        self.assertEqual(config.CURATED_MODELS[0][0], "gemini-2.5-flash-lite")
        self.assertNotIn("headspace", templates_txt.lower())
        self.assertNotIn("headspace", html.lower())
        root_dir = Path(__file__).resolve().parent.parent
        render_yaml = (root_dir / "render.yaml").read_text(encoding="utf-8")
        self.assertIn("council-lab", render_yaml)
        self.assertNotIn("headspace", render_yaml.lower())
        start_bat = (root_dir / "start.bat").read_text(encoding="utf-8")
        self.assertNotIn("headspace", start_bat.lower())
        for js_file in static_dir.glob("*.js"):
            txt = js_file.read_text(encoding="utf-8")
            self.assertNotIn("gemini-3.1-flash-lite", txt, f"Stale model ID in {js_file.name}")

    def test_guest_trial_two_sessions_and_ip_cap(self) -> None:
        with (
            patch.object(config, "ALLOW_GUEST_TRIAL", True),
            patch.object(config, "ALLOW_SERVER_KEY", False),
            patch.object(config, "DEFAULT_API_KEY", "server-secret-key"),
            patch.object(config, "GUEST_TRIAL_SESSIONS", 2),
            patch.object(config, "GUEST_TRIAL_CALLS_PER_SESSION", 5),
            patch.object(config, "TRIAL_MAX_IP_SESSIONS", 2),
        ):
            s0, _, d0 = invoke_handler("GET", "/api/trial/status")
            self.assertEqual(s0, 200)
            st0 = json.loads(d0)
            self.assertTrue(st0["enabled"])
            self.assertEqual(st0["sessionsRemaining"], 2)

            # Session 1 claimed with 1 click + sets HttpOnly cookie
            s1, hdr1, d1 = invoke_handler("POST", "/api/trial/start-session", {})
            self.assertEqual(s1, 200)
            set_cookie = hdr1.get("set-cookie", "")
            self.assertIn("cl_trial_token=", set_cookie)
            self.assertIn("HttpOnly", set_cookie)
            tr1 = json.loads(d1)["trial"]
            tok = tr1["trialToken"]
            self.assertTrue(tok.startswith("trl_"))
            self.assertEqual(tr1["sessionsRemaining"], 1)
            self.assertEqual(tr1["activeCallsRemaining"], 5)

            # Cookie alone (without ?trialToken=) resolves trial state cleanly
            sc_status, _, dc_status = invoke_handler("GET", "/api/trial/status", headers={"Cookie": f"cl_trial_token={tok}"})
            self.assertEqual(sc_status, 200)
            self.assertEqual(json.loads(dc_status)["sessionsRemaining"], 1)

            # Generate with trialToken consumes 1 active call; refunds on upstream failure
            with patch("backend.handler.call_gemini_rest", return_value={"text": "OK", "model": "mock", "latencyMs": 10}):
                sg, _, dg = invoke_handler("POST", "/api/generate", {"trialToken": tok, "contents": []})
                self.assertEqual(sg, 200)
                jg = json.loads(dg)
                self.assertEqual(jg["authSource"], "trial")
                self.assertEqual(jg["trial"]["activeCallsRemaining"], 4)

            with patch("backend.handler.call_gemini_rest", side_effect=security.UpstreamAPIError("boom", status_code=502)):
                sf, _, _ = invoke_handler("POST", "/api/generate", {"trialToken": tok, "contents": []})
                self.assertEqual(sf, 502)
            _, _, d_after_err = invoke_handler("GET", f"/api/trial/status?trialToken={tok}")
            self.assertEqual(json.loads(d_after_err)["activeCallsRemaining"], 4)

            # Session 2 claimed
            s2, _, d2 = invoke_handler("POST", "/api/trial/start-session", {"trialToken": tok})
            self.assertEqual(s2, 200)
            self.assertEqual(json.loads(d2)["trial"]["sessionsRemaining"], 0)

            # Session 3 must be rejected with 402 (even if client clears trialToken)
            s3, _, _ = invoke_handler("POST", "/api/trial/start-session", {})
            self.assertEqual(s3, 402)

    def test_cgnat_allows_multiple_distinct_users_under_daily_ip_cap(self) -> None:
        self.assertGreaterEqual(config.TRIAL_MAX_IP_SESSIONS, 10)
        self.assertEqual(config.TRIAL_IP_WINDOW_SEC, 86400)
        with (
            patch.object(config, "ALLOW_GUEST_TRIAL", True),
            patch.object(config, "DEFAULT_API_KEY", "server-secret-key"),
            patch.object(config, "GUEST_TRIAL_SESSIONS", 2),
        ):
            tokens = set()
            for _ in range(4):
                st, _, raw = invoke_handler("POST", "/api/trial/start-session", {})
                self.assertEqual(st, 200)
                tokens.add(json.loads(raw)["trial"]["trialToken"])
            self.assertEqual(len(tokens), 4)

    def test_token_scoped_user_runs_isolation(self) -> None:
        with patch.object(config, "ALLOW_SERVER_RUNS", False):
            # Unauthenticated -> local-only fallback flags
            su, _, du = invoke_handler("GET", "/api/runs")
            self.assertEqual(su, 200)
            self.assertFalse(json.loads(du)["cloudSynced"])
            spu, _, dpu = invoke_handler("POST", "/api/runs", {"id": "anon_1", "title": "Anon"})
            self.assertEqual(spu, 200)
            self.assertTrue(json.loads(dpu)["clientOnly"])

            with patch.object(config, "ALLOW_GUEST_TRIAL", True), patch.object(config, "DEFAULT_API_KEY", "srv"):
                _, _, da = invoke_handler("POST", "/api/trial/start-session", {})
                _, _, db = invoke_handler("POST", "/api/trial/start-session", {})
                tok_a = json.loads(da)["trial"]["trialToken"]
                tok_b = json.loads(db)["trial"]["trialToken"]

            # Save run under User A's trial token
            s_save, _, d_save = invoke_handler(
                "POST",
                "/api/runs",
                {"id": "run_alpha", "title": "Saudi SaaS Pricing", "messages": [{"text": "Hi"}], "verdict": {"headline": "Go"}},
                headers={"X-Trial-Token": tok_a},
            )
            self.assertEqual(s_save, 200)
            self.assertTrue(json.loads(d_save)["cloudSynced"])

            # User A sees run_alpha; User B does NOT
            _, _, da_list = invoke_handler("GET", "/api/runs", headers={"X-Trial-Token": tok_a})
            self.assertEqual([r["id"] for r in json.loads(da_list)["runs"]], ["run_alpha"])
            _, _, db_list = invoke_handler("GET", "/api/runs", headers={"Cookie": f"cl_trial_token={tok_b}"})
            self.assertEqual(json.loads(db_list)["runs"], [])

            # User B cannot read or delete User A's run
            sb_get, _, _ = invoke_handler("GET", "/api/runs/run_alpha", headers={"X-Trial-Token": tok_b})
            self.assertEqual(sb_get, 404)
            sb_del, _, db_del = invoke_handler("DELETE", "/api/runs/run_alpha", headers={"X-Trial-Token": tok_b})
            self.assertEqual(sb_del, 200)
            self.assertFalse(json.loads(db_del)["deleted"])

            # User A still has and can delete run_alpha
            sa_del, _, da_del = invoke_handler("DELETE", "/api/runs/run_alpha", headers={"X-Trial-Token": tok_a})
            self.assertEqual(sa_del, 200)
            self.assertTrue(json.loads(da_del)["deleted"])


if __name__ == "__main__":
    unittest.main()
