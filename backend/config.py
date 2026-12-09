"""Environment-driven configuration for Council Lab."""

from __future__ import annotations

import logging
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
RUNS_DIR = BASE_DIR / "runs"
ENV_FILE = BASE_DIR / ".env"

MAX_BODY_BYTES = 512 * 1024
MAX_GENERATION_BUDGET_SEC = 55.0

RUNS_DIR.mkdir(parents=True, exist_ok=True)


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.exists():
        return env
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        env[key.strip()] = val.strip().strip('"').strip("'")
    return env


def _get(env_vars: dict[str, str], key: str, default: str = "") -> str:
    val = os.environ.get(key)
    if val is not None and val != "":
        return val
    return env_vars.get(key, default)


ENV_VARS = load_env(ENV_FILE)

DEFAULT_API_KEY = _get(ENV_VARS, "GEMINI_API_KEY", "")
OWNER_PAID_GEMINI_KEY = _get(ENV_VARS, "OWNER_PAID_GEMINI_KEY", "") or DEFAULT_API_KEY
OWNER_PAID_GROQ_KEY = _get(ENV_VARS, "OWNER_PAID_GROQ_KEY", "")

DEFAULT_PORT = int(_get(ENV_VARS, "PORT", "8766"))
DEFAULT_HOST = os.environ.get("HOST") or ("0.0.0.0" if os.environ.get("PORT") and not ENV_VARS.get("HOST") else ENV_VARS.get("HOST", "127.0.0.1"))
IS_PUBLIC_BIND = DEFAULT_HOST not in ("127.0.0.1", "localhost", "::1")

ALLOW_SERVER_KEY = _get(ENV_VARS, "ALLOW_SERVER_KEY", "false" if IS_PUBLIC_BIND else "true").lower() == "true"
ALLOW_SERVER_RUNS = _get(ENV_VARS, "ALLOW_SERVER_RUNS", "false" if IS_PUBLIC_BIND else "true").lower() == "true"
ALLOW_DEMO_SUBSCRIBE = _get(ENV_VARS, "ALLOW_DEMO_SUBSCRIBE", "false" if IS_PUBLIC_BIND else "true").lower() == "true"

# Guest trials: 2 free sessions per token (localStorage + HttpOnly cookie), 15/24h per IP for mobile CGNAT
ALLOW_GUEST_TRIAL = _get(ENV_VARS, "ALLOW_GUEST_TRIAL", "true").lower() == "true"
GUEST_TRIAL_SESSIONS = int(_get(ENV_VARS, "GUEST_TRIAL_SESSIONS", "2"))
GUEST_TRIAL_CALLS_PER_SESSION = int(_get(ENV_VARS, "GUEST_TRIAL_CALLS_PER_SESSION", "10"))
TRIAL_MAX_IP_SESSIONS = int(_get(ENV_VARS, "TRIAL_MAX_IP_SESSIONS", "15"))
TRIAL_IP_WINDOW_SEC = int(_get(ENV_VARS, "TRIAL_IP_WINDOW_SEC", "86400"))

TRUST_PROXY_HEADERS = _get(ENV_VARS, "TRUST_PROXY_HEADERS", "false").lower() == "true"

REQUIRE_PRO_LICENSE = _get(ENV_VARS, "REQUIRE_PRO_LICENSE", "false").lower() == "true"
PRO_LICENSE_KEYS = {k.strip() for k in _get(ENV_VARS, "PRO_LICENSE_KEYS", "").split(",") if k.strip()}
LEMONSQUEEZY_VALIDATE = _get(ENV_VARS, "LEMONSQUEEZY_VALIDATE", "false").lower() == "true"

# Non-expiring Pay-As-You-Go Credit Packs
STARTER_PACK_CREDITS = int(_get(ENV_VARS, "STARTER_PACK_CREDITS", "25"))
FOUNDER_PACK_CREDITS = int(_get(ENV_VARS, "FOUNDER_PACK_CREDITS", "100"))
SUBSCRIPTION_MONTHLY_QUOTA = int(_get(ENV_VARS, "SUBSCRIPTION_MONTHLY_QUOTA", str(STARTER_PACK_CREDITS)))
SUBSCRIPTION_CHECKOUT_URL = _get(ENV_VARS, "SUBSCRIPTION_CHECKOUT_URL", "")
STARTER_PACK_URL = _get(ENV_VARS, "STARTER_PACK_URL", "") or SUBSCRIPTION_CHECKOUT_URL
FOUNDER_PACK_URL = _get(ENV_VARS, "FOUNDER_PACK_URL", "") or SUBSCRIPTION_CHECKOUT_URL

STRIPE_WEBHOOK_SECRET = _get(ENV_VARS, "STRIPE_WEBHOOK_SECRET", "")
LEMONSQUEEZY_WEBHOOK_SECRET = _get(ENV_VARS, "LEMONSQUEEZY_WEBHOOK_SECRET", "")
ADMIN_SECRET = _get(ENV_VARS, "ADMIN_SECRET", "")
TRIAL_IP_SALT = _get(ENV_VARS, "TRIAL_IP_SALT", ADMIN_SECRET or "council-lab-trial-salt")

DATA_DIR = Path(_get(ENV_VARS, "DATA_DIR", str(RUNS_DIR)))
DATA_DIR.mkdir(parents=True, exist_ok=True)
BILLING_DB_PATH = DATA_DIR / "billing.db"

SPONSOR_BANNER_TEXT = _get(ENV_VARS, "SPONSOR_BANNER_TEXT", "")
SPONSOR_BANNER_URL = _get(ENV_VARS, "SPONSOR_BANNER_URL", "")

SERVER_KEY_RPM_LIMIT = int(_get(ENV_VARS, "SERVER_KEY_RPM_LIMIT", "20"))
DEMO_RPM_LIMIT = int(_get(ENV_VARS, "DEMO_RPM_LIMIT", "3"))

ALLOWED_OPENAI_HOSTS = {
    h.strip().lower()
    for h in _get(ENV_VARS, "ALLOWED_OPENAI_HOSTS", "api.groq.com,api.openai.com,openrouter.ai,api.together.xyz").split(",")
    if h.strip()
}

PRO_TEMPLATE_IDS = {
    "saas_pricing",
    "marketing_launch",
    "tech_architecture",
    "study_debate",
}

ALLOWED_METRIC_EVENTS = {
    "debates_started",
    "briefs_generated",
    "share_links_copied",
    "png_cards_exported",
    "pro_modal_opened",
    "demo_subscribed",
    "sample_watched",
    "arena_run",
}

CURATED_FREE_PRO_MODELS = [
    ("gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite (Fast & Cost-Efficient)"),
    ("gemini-2.5-flash", "Gemini 2.5 Flash (High Reasoning)"),
    ("gemini-2.0-flash", "Gemini 2.0 Flash (Secondary Fallback)"),
]

FALLBACK_MODELS = [m_id for m_id, _ in CURATED_FREE_PRO_MODELS]

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("council_lab")
