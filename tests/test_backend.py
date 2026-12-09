"""Comprehensive unit & HTTP integration tests for Council Lab."""

from __future__ import annotations

import email.parser
import gzip
import hashlib
import hmac
import io
import json
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import billing, config, security
from backend.handler import CouncilHandler, process_billing_webhook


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


class SecurityAndBillingTests(unittest.TestCase):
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

    def test_stripe_signature_replay_and_multi_v1(self) -> None:
        secret = "whsec_test_123"
        body = b'{"type":"checkout.session.completed"}'
        now = 1_700_000_000
        sig_good = hmac.new(secret.encode(), f"{now}.".encode() + body, hashlib.sha256).hexdigest()

        header_multi = f"t={now},v1=deadbeef,v1={sig_good}"
        self.assertTrue(security.verify_stripe_signature(body, header_multi, secret, tolerance_sec=300, now=now + 60))
        self.assertFalse(security.verify_stripe_signature(body, header_multi, secret, tolerance_sec=300, now=now + 601))
        self.assertFalse(security.verify_stripe_signature(b"{}", header_multi, secret, tolerance_sec=300, now=now + 10))

    def test_atomic_credit_reservation_prevents_over_spend_under_concurrency(self) -> None:
        sub = billing.upsert_subscriber(email="race@test.dev", monthly_quota=5, db_path=self.db_path)
        token = sub["token"]
        results: list[str] = []
        lock = threading.Lock()

        def worker() -> None:
            _, status = billing.reserve_subscriber_credit(token, db_path=self.db_path)
            with lock:
                results.append(status)

        threads = [threading.Thread(target=worker) for _ in range(15)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()

        self.assertEqual(results.count("ok"), 5)
        self.assertEqual(results.count("quota_exceeded"), 10)
        final = billing.get_subscriber(token=token, db_path=self.db_path)
        self.assertEqual(final["used_this_period"], 5)
        self.assertEqual(final["remaining"], 0)

        refunded = billing.refund_subscriber_credit(token, db_path=self.db_path)
        self.assertEqual(refunded["remaining"], 1)

    def test_webhook_null_customer_details_and_delete_no_phantom_row(self) -> None:
        with patch.object(config, "BILLING_DB_PATH", self.db_path):
            process_billing_webhook(
                {
                    "type": "checkout.session.completed",
                    "data": {
                        "object": {
                            "id": "cs_1",
                            "subscription": "sub_stripe_1",
                            "customer_email": "buyer@example.com",
                            "customer_details": None,
                            "status": "paid",
                        }
                    },
                }
            )
            sub = billing.get_subscriber(email="buyer@example.com", db_path=self.db_path)
            self.assertIsNotNone(sub)
            self.assertEqual(sub["status"], "active")

            process_billing_webhook(
                {
                    "type": "customer.subscription.deleted",
                    "data": {"object": {"id": "sub_unknown_999"}},
                }
            )
            self.assertIsNone(billing.get_subscriber(email="", token="", db_path=self.db_path))

            process_billing_webhook(
                {
                    "type": "customer.subscription.deleted",
                    "data": {"object": {"id": "sub_stripe_1"}},
                }
            )
            sub_after = billing.get_subscriber(email="buyer@example.com", db_path=self.db_path)
            self.assertEqual(sub_after["status"], "canceled")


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

    def test_security_headers_csp_and_static_gzip(self) -> None:
        status, hdrs, raw = invoke_handler("GET", "/aiEngine.js", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(status, 200)
        self.assertIn("content-security-policy", hdrs)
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

    def test_email_lookup_blocked_without_admin_and_demo_tokens_isolated(self) -> None:
        with patch.object(config, "ALLOW_DEMO_SUBSCRIBE", True), patch.object(config, "DEMO_RPM_LIMIT", 5):
            s1, _, d1 = invoke_handler("POST", "/api/subscription/demo-activate", {})
            s2, _, d2 = invoke_handler("POST", "/api/subscription/demo-activate", {})
            self.assertEqual(s1, 200)
            self.assertEqual(s2, 200)
            tok1 = json.loads(d1)["token"]
            tok2 = json.loads(d2)["token"]
            self.assertNotEqual(tok1, tok2)

            sl_bad, _, _ = invoke_handler("POST", "/api/subscription/lookup", {"email": json.loads(d1)["subscriber"]["email"]})
            self.assertEqual(sl_bad, 403)

            sl_ok, _, dl_ok = invoke_handler("POST", "/api/subscription/lookup", {"token": tok1})
            self.assertEqual(sl_ok, 200)
            self.assertEqual(json.loads(dl_ok)["token"], tok1)

    def test_server_side_pro_gating_on_generate(self) -> None:
        with patch.object(config, "REQUIRE_PRO_LICENSE", True), patch.object(config, "PRO_LICENSE_KEYS", {"VALID-PRO"}):
            s_deny, _, _ = invoke_handler(
                "POST",
                "/api/generate",
                {"apiKey": "fake-byok", "templateId": "saas_pricing", "contents": []},
            )
            self.assertEqual(s_deny, 403)

            with patch("backend.handler.call_gemini_rest", return_value={"text": "OK", "model": "mock", "latencyMs": 10}):
                s_free, _, _ = invoke_handler(
                    "POST",
                    "/api/generate",
                    {"apiKey": "fake-byok", "templateId": "startup", "contents": []},
                )
                self.assertEqual(s_free, 200)

                s_pro, _, _ = invoke_handler(
                    "POST",
                    "/api/generate",
                    {"apiKey": "fake-byok", "templateId": "saas_pricing", "licenseKey": "VALID-PRO", "contents": []},
                )
                self.assertEqual(s_pro, 200)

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
        self.assertNotIn("dialogue_illusion", templates_txt)
        for js_file in static_dir.glob("*.js"):
            txt = js_file.read_text(encoding="utf-8")
            self.assertNotIn("Dialogue Lab", txt, f"Found Dialogue Lab in {js_file.name}")
            for match in re.findall(r'\$\("([A-Za-z0-9_]+)"\)', txt):
                if match not in html_ids and match not in dynamic_ids:
                    missing.append((js_file.name, match))
        self.assertEqual(missing, [], f"Missing HTML IDs referenced in JS: {missing}")

        for route in ("/", "/index.html", "/styles.css", "/app.js", "/aiEngine.js", "/i18n.js", "/state.js", "/prompts.js", "/render.js", "/templates.js", "/shareCard.js", "/api/config", "/api/trial/status", "/health"):
            status, _, _ = invoke_handler("GET", route)
            self.assertEqual(status, 200, f"GET {route} failed with {status}")

        # Verify v3.0 branding, model IDs, and Secondary Packs flags
        self.assertIn("gemini-2.5-flash-lite", config.FALLBACK_MODELS)
        self.assertEqual(config.CURATED_FREE_PRO_MODELS[0][0], "gemini-2.5-flash-lite")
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

    def test_credit_pack_webhooks_non_expiring_and_additive(self) -> None:
        with patch.object(config, "BILLING_DB_PATH", self.db_path):
            # 1) Stripe Starter Pack ($9 -> 25 credits, non-whitelabel)
            process_billing_webhook(
                {
                    "type": "checkout.session.completed",
                    "data": {
                        "object": {
                            "id": "cs_starter",
                            "customer_email": "founder@riyadh.sa",
                            "amount_total": 900,
                            "payment_intent": "pi_1",
                        }
                    },
                }
            )
            sub1 = billing.get_subscriber(email="founder@riyadh.sa", db_path=self.db_path)
            self.assertIsNotNone(sub1)
            self.assertEqual(sub1["credits_balance"], config.STARTER_PACK_CREDITS)
            self.assertEqual(sub1["is_whitelabel"], 0)

            # 2) LemonSqueezy Founder Pack top-up (+100 credits, enables white-label)
            process_billing_webhook(
                {
                    "meta": {"event_name": "order_created", "custom_data": {}},
                    "data": {
                        "id": "ord_999",
                        "attributes": {
                            "user_email": "founder@riyadh.sa",
                            "total": 2500,
                            "first_order_item": {"product_name": "Council Lab", "variant_name": "Founder Pack"},
                        },
                    },
                }
            )
            sub2 = billing.get_subscriber(email="founder@riyadh.sa", db_path=self.db_path)
            self.assertEqual(sub2["credits_balance"], config.STARTER_PACK_CREDITS + config.FOUNDER_PACK_CREDITS)
            self.assertEqual(sub2["is_whitelabel"], 1)

    def test_token_scoped_user_runs_isolation(self) -> None:
        with patch.object(config, "ALLOW_SERVER_RUNS", False):
            # Unauthenticated -> local-only fallback flags
            su, _, du = invoke_handler("GET", "/api/runs")
            self.assertEqual(su, 200)
            self.assertFalse(json.loads(du)["cloudSynced"])
            spu, _, dpu = invoke_handler("POST", "/api/runs", {"id": "anon_1", "title": "Anon"})
            self.assertEqual(spu, 200)
            self.assertTrue(json.loads(dpu)["clientOnly"])

            # Create two distinct tokens (User A subscriber, User B guest trial)
            sub_a = billing.upsert_subscriber(email="a@test.dev", add_credits=25, db_path=self.db_path)
            tok_a = sub_a["token"]
            with patch.object(config, "ALLOW_GUEST_TRIAL", True), patch.object(config, "DEFAULT_API_KEY", "srv"):
                _, _, dt = invoke_handler("POST", "/api/trial/start-session", {})
                tok_b = json.loads(dt)["trial"]["trialToken"]

            # Save run under User A
            s_save, _, d_save = invoke_handler(
                "POST",
                "/api/runs",
                {"id": "run_alpha", "title": "Saudi SaaS Pricing", "messages": [{"text": "Hi"}], "verdict": {"headline": "Go"}},
                headers={"X-Subscription-Token": tok_a},
            )
            self.assertEqual(s_save, 200)
            self.assertTrue(json.loads(d_save)["cloudSynced"])

            # User A sees run_alpha; User B does NOT
            _, _, da_list = invoke_handler("GET", "/api/runs", headers={"X-Subscription-Token": tok_a})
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
            sa_del, _, da_del = invoke_handler("DELETE", "/api/runs/run_alpha", headers={"X-Subscription-Token": tok_a})
            self.assertEqual(sa_del, 200)
            self.assertTrue(json.loads(da_del)["deleted"])


if __name__ == "__main__":
    unittest.main()
