import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = DatabaseSync;

interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial",
    sql: `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (username GLOB '[a-z]*' AND length(username) BETWEEN 3 AND 24),
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','member')),
  disabled INTEGER NOT NULL DEFAULT 0,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  active_space_id INTEGER REFERENCES spaces(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT,
  revoked_at INTEGER
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE spaces (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('personal','shared')),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  -- opaque reference to the backend (worker instance); the gateway resolves URL + secret from its own registry,
  -- never from client input.
  backend_ref TEXT NOT NULL UNIQUE,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX one_personal_space_per_user ON spaces(owner_user_id) WHERE kind = 'personal';
CREATE TABLE space_members (
  space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','editor')),
  added_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX space_members_user ON space_members(user_id);
CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor_user_id INTEGER,
  action TEXT NOT NULL,
  target TEXT,
  ip TEXT,
  detail TEXT
);
CREATE INDEX audit_at ON audit_events(at);
`,
  },
  {
    version: 2,
    name: "app_tokens",
    sql: `
-- App passwords: per-user, per-space, revocable credentials for native Paseo apps and app.paseo.sh.
-- Only a SHA-256 of the token is stored; the token itself is shown once at creation.
CREATE TABLE app_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX app_tokens_user ON app_tokens(user_id);
`,
  },
  {
    version: 3,
    name: "team_credentials",
    sql: `
-- Shared provider logins (e.g. a Claude subscription token) that administrators hand out. Only metadata lives here;
-- the secret itself is in a 0600 file in the gateway's private credentials directory (see vault.ts) and is never returned by any API.
CREATE TABLE credentials (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('claude_token','anthropic_api_key')),
  hint TEXT NOT NULL,
  everyone INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE credential_grants (
  credential_id INTEGER NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (credential_id, user_id)
);
CREATE INDEX credential_grants_user ON credential_grants(user_id);
`,
  },
  {
    version: 4,
    name: "openai_api_key_credentials",
    sql: `
-- Allow a third kind of shared login (an OpenAI API key for Codex). SQLite cannot alter a CHECK, so rebuild both tables,
-- keeping every row. The grants table is emptied first so dropping credentials cannot cascade-delete anyone's access.
CREATE TEMP TABLE _g AS SELECT * FROM credential_grants;
CREATE TEMP TABLE _c AS SELECT * FROM credentials;
DROP TABLE credential_grants;
DROP TABLE credentials;
CREATE TABLE credentials (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('claude_token','anthropic_api_key','openai_api_key')),
  hint TEXT NOT NULL,
  everyone INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE credential_grants (
  credential_id INTEGER NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (credential_id, user_id)
);
CREATE INDEX credential_grants_user ON credential_grants(user_id);
INSERT INTO credentials SELECT id, name, kind, hint, everyone, created_by, created_at, updated_at FROM _c;
INSERT INTO credential_grants SELECT credential_id, user_id FROM _g;
DROP TABLE _g;
DROP TABLE _c;
`,
  },
  {
    version: 5,
    name: "project_access",
    sql: `
-- Team mode: who a project (identified by its folder) is shared with. No rows = it belongs to the owner only.
CREATE TABLE project_access (
  root TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (root, user_id)
);
`,
  },
];

export function openDb(path: string): DB {
  if (path !== ":memory:") {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") {
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort */
    }
  }
  migrate(db);
  return db;
}

export function migrate(db: DB): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  const row = db.prepare("SELECT COALESCE(MAX(version),0) AS v FROM schema_migrations").get() as { v: number };
  for (const m of MIGRATIONS) {
    if (m.version <= row.v) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)").run(m.version, m.name, Date.now());
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}
