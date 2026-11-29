-- webtorrent-drop D1 schema: registry gate, takedown blocklist, telemetry events, and admin sessions

CREATE TABLE IF NOT EXISTS sites (
  info_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  owner_key_hash TEXT NOT NULL,
  meta_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_sites_expires_at ON sites(expires_at);

CREATE TABLE IF NOT EXISTS blocked_sites (
  info_hash TEXT PRIMARY KEY,
  blocked_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_blocked_sites_blocked_at ON blocked_sites(blocked_at DESC);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('beacon', 'report')),
  event_type TEXT NOT NULL DEFAULT '',
  info_hash TEXT,
  ip_prefix TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  ref TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_events_kind_created_at ON events(kind, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_events_info_hash_created_at ON events(info_hash, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_events_event_type_created_at ON events(event_type, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_events_expires_at ON events(expires_at);

CREATE TABLE IF NOT EXISTS admin_sessions (
  sid TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at);
