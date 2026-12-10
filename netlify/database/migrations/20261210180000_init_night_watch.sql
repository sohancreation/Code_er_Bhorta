CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  next_seq INTEGER NOT NULL DEFAULT 1,
  state_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS event_inbox (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload_canonical TEXT NOT NULL,
  event_json JSONB NOT NULL,
  compiled_rules_json JSONB,
  compile_failed BOOLEAN NOT NULL DEFAULT FALSE,
  arrived_at_ms BIGINT NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_event_inbox_session_seq ON event_inbox (session_id, seq);

CREATE TABLE IF NOT EXISTS event_results (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload_canonical TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS rule_cache (
  text_hash TEXT PRIMARY KEY,
  rule_text TEXT NOT NULL,
  compiled_json JSONB NOT NULL,
  model_used TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
