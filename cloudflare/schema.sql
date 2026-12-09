-- Cloudflare D1 Schema for Council Lab Edge API
CREATE TABLE IF NOT EXISTS guest_trials (
  trial_token TEXT PRIMARY KEY,
  ip_hash TEXT NOT NULL,
  sessions_total INTEGER NOT NULL DEFAULT 2,
  sessions_used INTEGER NOT NULL DEFAULT 0,
  active_calls_remaining INTEGER NOT NULL DEFAULT 10,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guest_trials_ip ON guest_trials (ip_hash, created_at);

CREATE TABLE IF NOT EXISTS user_runs (
  id TEXT PRIMARY KEY,
  owner_token TEXT NOT NULL,
  title TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_runs_owner ON user_runs (owner_token, created_at DESC);

CREATE TABLE IF NOT EXISTS metrics (
  event TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
