"""Security utilities: SSRF protection, rate limiting, webhook & admin verification."""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import socket
import threading
import time
import urllib.parse
import urllib.request
from collections import defaultdict, deque

from backend import config


class UpstreamAPIError(RuntimeError):
    def __init__(self, message: str, status_code: int = 502, retry_after_sec: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.retry_after_sec = retry_after_sec


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Block HTTP 3xx redirects so allowlisted endpoints cannot pivot to internal hosts."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        raise UpstreamAPIError("HTTP redirects are blocked on proxied AI endpoints.", status_code=400)


_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: dict[str, dict[str, deque[float]]] = defaultdict(lambda: defaultdict(deque))
_RATE_CALL_COUNT = 0


def _prune_rate_buckets(cutoff: float) -> None:
    for bucket_map in _RATE_BUCKETS.values():
        stale_ips = []
        for ip, q in bucket_map.items():
            while q and q[0] < cutoff:
                q.popleft()
            if not q:
                stale_ips.append(ip)
        for ip in stale_ips:
            del bucket_map[ip]


def check_ip_rate_limit(client_ip: str, limit_per_min: int, bucket: str = "default") -> int | None:
    """Return retry-after seconds if client_ip exceeded limit_per_min, else None."""
    global _RATE_CALL_COUNT
    if limit_per_min <= 0:
        return None
    now = time.time()
    cutoff = now - 60.0
    with _RATE_LOCK:
        _RATE_CALL_COUNT += 1
        if _RATE_CALL_COUNT % 250 == 0 or len(_RATE_BUCKETS[bucket]) > 2000:
            _prune_rate_buckets(cutoff)
        q = _RATE_BUCKETS[bucket][client_ip]
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= limit_per_min:
            wait = max(1, int(60 - (now - q[0])) + 1)
            return wait
        q.append(now)
    return None


def reset_rate_limits() -> None:
    """Clear in-memory rate limit buckets (intended for unit tests)."""
    with _RATE_LOCK:
        _RATE_BUCKETS.clear()


def resolve_client_ip(headers, direct_ip: str) -> str:  # noqa: ANN001
    """Only trust proxy headers when TRUST_PROXY_HEADERS is explicitly enabled."""
    if config.TRUST_PROXY_HEADERS:
        forwarded = (headers.get("X-Forwarded-For") or "").split(",")[0].strip()
        if forwarded:
            return forwarded
        real_ip = (headers.get("X-Real-IP") or "").strip()
        if real_ip:
            return real_ip
    return direct_ip


def _is_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped:
        ip_obj = ip_obj.ipv4_mapped
    return (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_reserved
        or ip_obj.is_multicast
        or ip_obj.is_unspecified
    )


def validate_openai_endpoint(url: str, allowed_hosts: set[str] | None = None) -> str:
    """Prevent SSRF by enforcing HTTPS, allowlisted hosts, and non-private IPv4/IPv6 resolution."""
    cleaned = (url or "").strip()
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.scheme != "https" or not parsed.hostname:
        raise UpstreamAPIError("Endpoint URL must use https:// with a valid hostname.", status_code=400)
    if parsed.username or parsed.password:
        raise UpstreamAPIError("Userinfo credentials are not permitted in endpoint URLs.", status_code=400)
    host = parsed.hostname.lower()
    hosts_allowlist = config.ALLOWED_OPENAI_HOSTS if allowed_hosts is None else allowed_hosts
    if not hosts_allowlist or host not in hosts_allowlist:
        allowed_str = ", ".join(sorted(hosts_allowlist)) if hosts_allowlist else "(none)"
        raise UpstreamAPIError(
            f"Host '{host}' is not in ALLOWED_OPENAI_HOSTS ({allowed_str}).",
            status_code=400,
        )
    try:
        addr_infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
    except Exception as exc:
        raise UpstreamAPIError(f"Could not resolve endpoint host '{host}': {exc}", status_code=400) from exc

    if not addr_infos:
        raise UpstreamAPIError(f"Endpoint host '{host}' resolved to no addresses.", status_code=400)

    for info in addr_infos:
        raw_ip = info[4][0].split("%", 1)[0]
        ip_obj = ipaddress.ip_address(raw_ip)
        if _is_blocked_ip(ip_obj):
            raise UpstreamAPIError("Private or local network endpoints are blocked.", status_code=400)
    return cleaned


def is_safe_http_url(url: str) -> bool:
    parsed = urllib.parse.urlparse((url or "").strip())
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


def is_admin_authorized(headers) -> bool:  # noqa: ANN001
    """Require non-empty ADMIN_SECRET and constant-time header match."""
    if not config.ADMIN_SECRET:
        return False
    provided = headers.get("X-Admin-Secret") or ""
    return hmac.compare_digest(provided, config.ADMIN_SECRET)


def verify_stripe_signature(raw_body: bytes, sig_header: str, secret: str, tolerance_sec: int = 300, now: float | None = None) -> bool:
    """Verify Stripe webhook HMAC-SHA256 signature and enforce timestamp replay tolerance."""
    if not sig_header or not secret:
        return False
    ts_str: str | None = None
    v1_sigs: list[str] = []
    for item in sig_header.split(","):
        if "=" not in item:
            continue
        k, v = item.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k == "t" and ts_str is None:
            ts_str = v
        elif k == "v1" and v:
            v1_sigs.append(v)

    if not ts_str or not v1_sigs:
        return False
    try:
        ts_val = int(ts_str)
    except ValueError:
        return False

    cur = time.time() if now is None else now
    if tolerance_sec > 0 and abs(cur - ts_val) > tolerance_sec:
        return False

    signed = f"{ts_str}.".encode("utf-8") + raw_body
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(expected, sig) for sig in v1_sigs)


def verify_lemonsqueezy_signature(raw_body: bytes, sig_header: str, secret: str) -> bool:
    if not sig_header or not secret:
        return False
    expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, sig_header.strip())
