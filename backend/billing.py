"""SQLite persistence for non-expiring credit packs, guest trials, scoped cloud history, and metrics."""

from __future__ import annotations

import hashlib
import json
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from backend import config

_DB_LOCK = threading.Lock()


@contextmanager
def _connect(db_path: Path | None = None) -> Iterator[sqlite3.Connection]:
    path = db_path or config.BILLING_DB_PATH
    conn = sqlite3.connect(path, timeout=10.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=5000")
        yield conn
    finally:
        conn.close()


def init_billing_db(db_path: Path | None = None) -> None:
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS subscribers (
                token TEXT PRIMARY KEY,
                email TEXT UNIQUE,
                plan TEXT NOT NULL DEFAULT 'starter_pack',
                status TEXT NOT NULL DEFAULT 'active',
                monthly_quota INTEGER NOT NULL DEFAULT 25,
                used_this_period INTEGER NOT NULL DEFAULT 0,
                credits_balance INTEGER NOT NULL DEFAULT 0,
                is_whitelabel INTEGER NOT NULL DEFAULT 0,
                period_reset_at INTEGER NOT NULL DEFAULT 0,
                external_id TEXT,
                created_at INTEGER NOT NULL
            )
            """
        )
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(subscribers)").fetchall()}
        if "credits_balance" not in cols:
            conn.execute("ALTER TABLE subscribers ADD COLUMN credits_balance INTEGER NOT NULL DEFAULT 0")
            conn.execute(
                "UPDATE subscribers SET credits_balance = MAX(0, monthly_quota - used_this_period) WHERE credits_balance = 0 AND monthly_quota > 0"
            )
        if "is_whitelabel" not in cols:
            conn.execute("ALTER TABLE subscribers ADD COLUMN is_whitelabel INTEGER NOT NULL DEFAULT 0")

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS metrics (
                event TEXT PRIMARY KEY,
                count INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS validated_licenses (
                key_hash TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                validated_at INTEGER NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS guest_trials (
                trial_token TEXT PRIMARY KEY,
                ip_hash TEXT NOT NULL,
                sessions_total INTEGER NOT NULL DEFAULT 2,
                sessions_used INTEGER NOT NULL DEFAULT 0,
                active_calls_remaining INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_guest_trials_ip ON guest_trials (ip_hash, created_at)")

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_runs (
                id TEXT PRIMARY KEY,
                owner_token TEXT NOT NULL,
                title TEXT,
                payload_json TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_user_runs_owner ON user_runs (owner_token, created_at DESC)")
        conn.commit()


def _enrich_subscriber(row: sqlite3.Row) -> dict:
    rec = dict(row)
    balance = max(0, int(rec.get("credits_balance", 0)))
    rec["credits_balance"] = balance
    rec["creditsBalance"] = balance
    rec["remaining"] = balance
    rec["isWhitelabel"] = bool(rec.get("is_whitelabel", 0))
    return rec


def increment_metric(event: str, db_path: Path | None = None) -> None:
    if event not in config.ALLOWED_METRIC_EVENTS:
        return
    now = int(time.time())
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute(
            """
            INSERT INTO metrics (event, count, updated_at) VALUES (?, 1, ?)
            ON CONFLICT(event) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at
            """,
            (event, now),
        )
        conn.commit()


def get_metrics(db_path: Path | None = None) -> dict[str, int]:
    with _DB_LOCK, _connect(db_path) as conn:
        rows = conn.execute("SELECT event, count FROM metrics ORDER BY event").fetchall()
    return {row[0]: int(row[1]) for row in rows}


def get_subscriber(token: str = "", email: str = "", db_path: Path | None = None) -> dict | None:
    if not token and not email:
        return None
    with _DB_LOCK, _connect(db_path) as conn:
        if token:
            row = conn.execute("SELECT * FROM subscribers WHERE token = ?", (token.strip(),)).fetchone()
        else:
            row = conn.execute("SELECT * FROM subscribers WHERE lower(email) = lower(?)", (email.strip(),)).fetchone()
        if not row:
            return None
        return _enrich_subscriber(row)


def upsert_subscriber(
    *,
    email: str | None = None,
    plan: str = "starter_pack",
    status: str = "active",
    monthly_quota: int | None = None,
    add_credits: int | None = None,
    set_credits: int | None = None,
    is_whitelabel: bool | None = None,
    external_id: str | None = None,
    token: str | None = None,
    reset_usage: bool = False,
    db_path: Path | None = None,
) -> dict:
    """Create or update a pay-as-you-go credit pack holder (never expires)."""
    now = int(time.time())
    clean_email = email.strip() if email else None
    default_credits = monthly_quota if monthly_quota is not None else config.STARTER_PACK_CREDITS

    with _DB_LOCK, _connect(db_path) as conn:
        existing = None
        if clean_email:
            existing = conn.execute("SELECT * FROM subscribers WHERE lower(email) = lower(?)", (clean_email,)).fetchone()
        if not existing and external_id:
            existing = conn.execute("SELECT * FROM subscribers WHERE external_id = ?", (external_id,)).fetchone()

        if existing:
            cur_bal = int(existing["credits_balance"])
            if set_credits is not None:
                new_bal = max(0, int(set_credits))
            elif add_credits is not None:
                new_bal = cur_bal + max(0, int(add_credits))
            elif reset_usage:
                new_bal = max(cur_bal, int(default_credits))
            else:
                new_bal = cur_bal

            new_wl = int(is_whitelabel) if is_whitelabel is not None else int(existing["is_whitelabel"])
            new_quota = max(int(existing["monthly_quota"]), new_bal)
            conn.execute(
                """
                UPDATE subscribers
                SET status = ?,
                    plan = ?,
                    monthly_quota = ?,
                    credits_balance = ?,
                    is_whitelabel = ?,
                    external_id = COALESCE(?, external_id)
                WHERE token = ?
                """,
                (status, plan, new_quota, new_bal, new_wl, external_id, existing["token"]),
            )
            conn.commit()
            final_token = existing["token"]
        else:
            final_token = token or f"sub_{secrets.token_urlsafe(18)}"
            initial_credits = (
                max(0, int(set_credits))
                if set_credits is not None
                else max(0, int(add_credits))
                if add_credits is not None
                else max(0, int(default_credits))
            )
            wl_flag = int(bool(is_whitelabel or plan == "founder_pack"))
            conn.execute(
                """
                INSERT INTO subscribers (
                    token, email, plan, status, monthly_quota, used_this_period,
                    credits_balance, is_whitelabel, period_reset_at, external_id, created_at
                )
                VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)
                """,
                (final_token, clean_email, plan, status, initial_credits, initial_credits, wl_flag, external_id, now),
            )
            conn.commit()
    return get_subscriber(token=final_token, db_path=db_path) or {}


def cancel_subscriber(*, external_id: str | None = None, email: str | None = None, db_path: Path | None = None) -> bool:
    """Cancel an existing subscriber/pack without inserting a phantom row if none exists."""
    clean_email = email.strip() if email else None
    with _DB_LOCK, _connect(db_path) as conn:
        cur = None
        if external_id:
            cur = conn.execute("UPDATE subscribers SET status = 'canceled' WHERE external_id = ?", (external_id,))
        if (not cur or cur.rowcount == 0) and clean_email:
            cur = conn.execute("UPDATE subscribers SET status = 'canceled' WHERE lower(email) = lower(?)", (clean_email,))
        conn.commit()
        return bool(cur and cur.rowcount > 0)


def reserve_subscriber_credit(token: str, db_path: Path | None = None) -> tuple[dict | None, str]:
    """Atomically deduct 1 credit from non-expiring credits_balance before calling upstream."""
    tok = (token or "").strip()
    if not tok:
        return None, "missing"
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM subscribers WHERE token = ?", (tok,)).fetchone()
        if not row:
            conn.rollback()
            return None, "not_found"
        if row["status"] != "active":
            conn.rollback()
            return _enrich_subscriber(row), "inactive"

        cur = conn.execute(
            """
            UPDATE subscribers
            SET credits_balance = credits_balance - 1,
                used_this_period = used_this_period + 1
            WHERE token = ? AND status = 'active' AND credits_balance > 0
            """,
            (tok,),
        )
        if cur.rowcount == 0:
            latest = conn.execute("SELECT * FROM subscribers WHERE token = ?", (tok,)).fetchone()
            conn.commit()
            return (_enrich_subscriber(latest) if latest else _enrich_subscriber(row)), "quota_exceeded"

        updated = conn.execute("SELECT * FROM subscribers WHERE token = ?", (tok,)).fetchone()
        conn.commit()
        return (_enrich_subscriber(updated) if updated else _enrich_subscriber(row)), "ok"


def refund_subscriber_credit(token: str, db_path: Path | None = None) -> dict | None:
    """Refund 1 reserved credit when an upstream provider call fails."""
    tok = (token or "").strip()
    if not tok:
        return None
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute(
            """
            UPDATE subscribers
            SET credits_balance = credits_balance + 1,
                used_this_period = MAX(0, used_this_period - 1)
            WHERE token = ? AND status = 'active'
            """,
            (tok,),
        )
        row = conn.execute("SELECT * FROM subscribers WHERE token = ?", (tok,)).fetchone()
        conn.commit()
    return _enrich_subscriber(row) if row else None


def _hash_license(license_key: str) -> str:
    return hashlib.sha256(license_key.strip().encode("utf-8")).hexdigest()


def cache_validated_license(license_key: str, source: str = "lemonsqueezy", db_path: Path | None = None) -> None:
    key_hash = _hash_license(license_key)
    now = int(time.time())
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute(
            """
            INSERT INTO validated_licenses (key_hash, source, validated_at) VALUES (?, ?, ?)
            ON CONFLICT(key_hash) DO UPDATE SET source = excluded.source, validated_at = excluded.validated_at
            """,
            (key_hash, source, now),
        )
        conn.commit()


def is_license_cached(license_key: str, db_path: Path | None = None) -> bool:
    if not license_key or not license_key.strip():
        return False
    key_hash = _hash_license(license_key)
    with _DB_LOCK, _connect(db_path) as conn:
        row = conn.execute("SELECT 1 FROM validated_licenses WHERE key_hash = ?", (key_hash,)).fetchone()
    return row is not None


# --- Guest Trial Sessions (2 free sessions per token, 24h CGNAT-safe IP cap) ---

def hash_client_ip(client_ip: str) -> str:
    raw = f"{config.TRIAL_IP_SALT}:{client_ip}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _format_trial(row: sqlite3.Row | dict, ip_remaining: int | None = None) -> dict:
    total = int(row["sessions_total"])
    used = int(row["sessions_used"])
    tok_remaining = max(0, total - used)
    effective_remaining = tok_remaining if ip_remaining is None else min(tok_remaining, max(0, ip_remaining))
    return {
        "trialToken": row["trial_token"],
        "sessionsTotal": total,
        "sessionsUsed": used,
        "sessionsRemaining": effective_remaining,
        "activeCallsRemaining": max(0, int(row["active_calls_remaining"])),
    }


def _ip_used_sessions(conn: sqlite3.Connection, ip_h: str, now: int) -> int:
    cutoff = now - config.TRIAL_IP_WINDOW_SEC
    row = conn.execute(
        "SELECT COALESCE(SUM(sessions_used), 0) AS used FROM guest_trials WHERE ip_hash = ? AND created_at >= ?",
        (ip_h, cutoff),
    ).fetchone()
    return int(row["used"]) if row else 0


def get_trial_status(trial_token: str, client_ip: str, db_path: Path | None = None) -> dict:
    tok = (trial_token or "").strip()
    ip_h = hash_client_ip(client_ip)
    now = int(time.time())
    with _DB_LOCK, _connect(db_path) as conn:
        ip_used = _ip_used_sessions(conn, ip_h, now)
        ip_remaining = max(0, config.TRIAL_MAX_IP_SESSIONS - ip_used)
        if tok:
            row = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
            if row:
                return _format_trial(row, ip_remaining=ip_remaining)
    total = config.GUEST_TRIAL_SESSIONS
    rem = min(total, ip_remaining)
    return {
        "trialToken": "",
        "sessionsTotal": total,
        "sessionsUsed": max(0, total - rem),
        "sessionsRemaining": rem,
        "activeCallsRemaining": 0,
    }


def start_trial_session(trial_token: str, client_ip: str, db_path: Path | None = None) -> tuple[dict, str]:
    """Claim or reuse a guest trial token and atomically unlock 1 free server session."""
    tok = (trial_token or "").strip()
    ip_h = hash_client_ip(client_ip)
    now = int(time.time())
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        ip_used = _ip_used_sessions(conn, ip_h, now)
        if ip_used >= config.TRIAL_MAX_IP_SESSIONS:
            row = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone() if tok else None
            conn.commit()
            status = _format_trial(row, ip_remaining=0) if row else {
                "trialToken": tok,
                "sessionsTotal": config.GUEST_TRIAL_SESSIONS,
                "sessionsUsed": config.GUEST_TRIAL_SESSIONS,
                "sessionsRemaining": 0,
                "activeCallsRemaining": 0,
            }
            return status, "limit_reached"

        row = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone() if tok else None
        if not row:
            tok = f"trl_{secrets.token_urlsafe(18)}"
            conn.execute(
                """
                INSERT INTO guest_trials (trial_token, ip_hash, sessions_total, sessions_used, active_calls_remaining, created_at, updated_at)
                VALUES (?, ?, ?, 1, ?, ?, ?)
                """,
                (tok, ip_h, config.GUEST_TRIAL_SESSIONS, config.GUEST_TRIAL_CALLS_PER_SESSION, now, now),
            )
            created = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
            conn.commit()
            ip_rem = max(0, config.TRIAL_MAX_IP_SESSIONS - (ip_used + 1))
            return _format_trial(created, ip_remaining=ip_rem), "ok"

        if int(row["sessions_used"]) >= int(row["sessions_total"]):
            conn.commit()
            ip_rem = max(0, config.TRIAL_MAX_IP_SESSIONS - ip_used)
            return _format_trial(row, ip_remaining=ip_rem), "limit_reached"

        conn.execute(
            """
            UPDATE guest_trials
            SET sessions_used = sessions_used + 1,
                active_calls_remaining = ?,
                updated_at = ?
            WHERE trial_token = ? AND sessions_used < sessions_total
            """,
            (config.GUEST_TRIAL_CALLS_PER_SESSION, now, tok),
        )
        updated = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
        conn.commit()
        ip_rem = max(0, config.TRIAL_MAX_IP_SESSIONS - (ip_used + 1))
        return _format_trial(updated, ip_remaining=ip_rem), "ok"


def reserve_trial_call(trial_token: str, db_path: Path | None = None) -> tuple[dict | None, str]:
    tok = (trial_token or "").strip()
    if not tok:
        return None, "missing"
    now = int(time.time())
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
        if not row:
            conn.rollback()
            return None, "not_found"
        cur = conn.execute(
            """
            UPDATE guest_trials
            SET active_calls_remaining = active_calls_remaining - 1, updated_at = ?
            WHERE trial_token = ? AND active_calls_remaining > 0
            """,
            (now, tok),
        )
        if cur.rowcount == 0:
            conn.commit()
            return _format_trial(row), "no_calls_left"
        updated = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
        conn.commit()
        return _format_trial(updated), "ok"


def refund_trial_call(trial_token: str, db_path: Path | None = None) -> dict | None:
    tok = (trial_token or "").strip()
    if not tok:
        return None
    now = int(time.time())
    with _DB_LOCK, _connect(db_path) as conn:
        conn.execute(
            "UPDATE guest_trials SET active_calls_remaining = active_calls_remaining + 1, updated_at = ? WHERE trial_token = ?",
            (now, tok),
        )
        row = conn.execute("SELECT * FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
        conn.commit()
    return _format_trial(row) if row else None


def is_valid_trial_token(trial_token: str, db_path: Path | None = None) -> bool:
    tok = (trial_token or "").strip()
    if not tok:
        return False
    with _DB_LOCK, _connect(db_path) as conn:
        row = conn.execute("SELECT 1 FROM guest_trials WHERE trial_token = ?", (tok,)).fetchone()
    return row is not None


# --- Token-Scoped Cloud Run History Sync ---

def list_user_runs(owner_token: str, limit: int = 50, db_path: Path | None = None) -> list[dict]:
    tok = (owner_token or "").strip()
    if not tok:
        return []
    with _DB_LOCK, _connect(db_path) as conn:
        rows = conn.execute(
            "SELECT id, title, payload_json, created_at FROM user_runs WHERE owner_token = ? ORDER BY created_at DESC LIMIT ?",
            (tok, limit),
        ).fetchall()
    out = []
    for row in rows:
        try:
            payload = json.loads(row["payload_json"])
        except Exception:
            payload = {}
        out.append(
            {
                "id": row["id"],
                "title": row["title"] or payload.get("title") or "",
                "createdAt": payload.get("createdAt"),
                "turnCount": len(payload.get("messages", [])),
                "hasVerdict": bool(payload.get("verdict")),
            }
        )
    return out


def get_user_run(owner_token: str, run_id: str, db_path: Path | None = None) -> dict | None:
    tok = (owner_token or "").strip()
    rid = (run_id or "").strip()
    if not tok or not rid:
        return None
    with _DB_LOCK, _connect(db_path) as conn:
        row = conn.execute(
            "SELECT payload_json FROM user_runs WHERE id = ? AND owner_token = ?",
            (rid, tok),
        ).fetchone()
    if not row:
        return None
    try:
        return json.loads(row["payload_json"])
    except Exception:
        return None


def save_user_run(owner_token: str, run_id: str, title: str, payload: dict, db_path: Path | None = None) -> str:
    tok = (owner_token or "").strip()
    rid = "".join(c for c in (run_id or "") if c.isalnum() or c in "-_")
    if not rid:
        rid = f"council_{int(time.time())}_{secrets.token_hex(4)}"
    now = int(time.time())
    safe_title = str(title or "")[:120]

    with _DB_LOCK, _connect(db_path) as conn:
        existing = conn.execute("SELECT owner_token FROM user_runs WHERE id = ?", (rid,)).fetchone()
        if existing and existing["owner_token"] != tok:
            # Never allow overwriting another token's run ID
            rid = f"council_{int(time.time())}_{secrets.token_hex(5)}"
            payload = {**payload, "id": rid}
        raw_json = json.dumps(payload, ensure_ascii=False)
        conn.execute(
            """
            INSERT INTO user_runs (id, owner_token, title, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                payload_json = excluded.payload_json
            WHERE user_runs.owner_token = excluded.owner_token
            """,
            (rid, tok, safe_title, raw_json, now),
        )
        conn.commit()
    return rid


def delete_user_run(owner_token: str, run_id: str, db_path: Path | None = None) -> bool:
    tok = (owner_token or "").strip()
    rid = (run_id or "").strip()
    if not tok or not rid:
        return False
    with _DB_LOCK, _connect(db_path) as conn:
        cur = conn.execute("DELETE FROM user_runs WHERE id = ? AND owner_token = ?", (rid, tok))
        conn.commit()
        return cur.rowcount > 0
