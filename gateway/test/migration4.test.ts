import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "../src/db.ts";

test("upgrading from schema 3 keeps every shared login and who it was granted to, and allows the new OpenAI kind", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  // build the exact v3 schema by running migrations, then rewind the marker to 3 and put data in
  migrate(db);
  db.exec("DELETE FROM schema_migrations WHERE version >= 4"); db.exec("DROP TABLE project_access");
  db.exec(`DROP TABLE credential_grants; DROP TABLE credentials;
    CREATE TABLE credentials (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, kind TEXT NOT NULL CHECK (kind IN ('claude_token','anthropic_api_key')), hint TEXT NOT NULL, everyone INTEGER NOT NULL DEFAULT 0, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE credential_grants (credential_id INTEGER NOT NULL REFERENCES credentials(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (credential_id, user_id));
    CREATE INDEX credential_grants_user ON credential_grants(user_id);`);
  assert.throws(() => db.exec("INSERT INTO credentials (name,kind,hint,created_at,updated_at) VALUES ('x','openai_api_key','h',1,1)"), "the old schema refuses the new kind");
  db.exec("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES (1,'sam','Sam','x','admin',1,1),(2,'jay','Jay','x','member',1,1)");
  db.exec("INSERT INTO credentials (id,name,kind,hint,everyone,created_by,created_at,updated_at) VALUES (1,'Team Claude','claude_token','sk-ant-oat0…abcd',0,1,1,1),(2,'Key','anthropic_api_key','h',1,NULL,1,1)");
  db.exec("INSERT INTO credential_grants VALUES (1,2)");
  migrate(db);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM credentials").get() as { c: number }).c, 2);
  assert.deepEqual(db.prepare("SELECT credential_id, user_id FROM credential_grants").all().map((r) => ({ ...r })), [{ credential_id: 1, user_id: 2 }]);
  db.exec("INSERT INTO credentials (name,kind,hint,everyone,created_at,updated_at) VALUES ('OpenAI','openai_api_key','h',1,1,1)");
  assert.throws(() => db.exec("INSERT INTO credentials (name,kind,hint,everyone,created_at,updated_at) VALUES ('Bad','nope','h',1,1,1)"));
  db.exec("DELETE FROM credentials WHERE id = 1");
  assert.equal((db.prepare("SELECT COUNT(*) c FROM credential_grants").get() as { c: number }).c, 0, "grants still cascade-delete with their login");
});
