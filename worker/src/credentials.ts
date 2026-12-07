import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/**
 * Team credentials are delivered by merging an `env` block into the space owner's `~/.claude/settings.json`, which Claude Code
 * (and Paseo's Claude provider) read at the start of every session. That takes effect for the next session without restarting the
 * daemon, so running agents are not interrupted. We only ever touch the keys listed here, remember which ones WE set, and remove only
 * those when access is revoked; anything else the user keeps in that file is left alone.
 */
export const MANAGED_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
/** Codex does not read Claude's settings; it reads ~/.codex/auth.json. An OpenAI API key is delivered there, but only when the user has no login of their own. */
export const CODEX_KEY = "CODEX_API_KEY";
type ManagedKey = (typeof MANAGED_KEYS)[number];
const VALUE_RE = /^[A-Za-z0-9._~+\-/=]{16,2048}$/; // tokens/API keys: no whitespace, quotes or control characters

export interface ApplyResult { applied: string[]; removed: string[]; skipped?: string[] }

function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function applyCredentialEnv(home: string, wanted: Record<string, unknown>): ApplyResult {
  const clean: Partial<Record<ManagedKey, string>> = {};
  let codexKey: string | null = null;
  for (const [k, v] of Object.entries(wanted)) {
    if (k === CODEX_KEY) {
      if (typeof v !== "string" || !VALUE_RE.test(v)) throw new Error("invalid credential value");
      codexKey = v;
      continue;
    }
    if (!(MANAGED_KEYS as readonly string[]).includes(k)) throw new Error("unsupported credential key");
    if (typeof v !== "string" || !VALUE_RE.test(v)) throw new Error("invalid credential value");
    clean[k as ManagedKey] = v;
  }
  const dir = join(home, ".claude");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsPath = join(dir, "settings.json");
  const markerPath = join(dir, ".paseo-together-managed.json");

  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      settings = parsed as Record<string, unknown>;
    } catch {
      throw new Error("existing Claude settings are not valid JSON; refusing to overwrite"); // never destroy the user's file
    }
  }
  let previouslyManaged: string[] = [];
  try { previouslyManaged = (JSON.parse(readFileSync(markerPath, "utf8")) as { keys?: string[] }).keys?.filter((k) => (MANAGED_KEYS as readonly string[]).includes(k)) ?? []; } catch { /* first run */ }

  const envBlock: Record<string, unknown> = settings.env !== null && typeof settings.env === "object" && !Array.isArray(settings.env) ? { ...(settings.env as Record<string, unknown>) } : {};
  const removed: string[] = [];
  for (const k of previouslyManaged) if (!(k in clean) && k in envBlock) { delete envBlock[k]; removed.push(k); }
  for (const [k, v] of Object.entries(clean)) envBlock[k] = v;
  if (Object.keys(envBlock).length) settings.env = envBlock; else delete settings.env;

  const next = JSON.stringify(settings, null, 2) + "\n";
  let current = "";
  try { current = readFileSync(settingsPath, "utf8"); } catch { /* none yet */ }
  if (current !== next) writeAtomic(settingsPath, next);
  writeAtomic(markerPath, JSON.stringify({ keys: Object.keys(clean) }) + "\n");
  const codex = applyCodexKey(home, codexKey);
  return { applied: [...Object.keys(clean), ...(codex === "applied" ? [CODEX_KEY] : [])], removed: [...removed, ...(codex === "removed" ? [CODEX_KEY] : [])], ...(codex === "skipped" ? { skipped: [CODEX_KEY] } : {}) };
}

/** Writes (or removes) the shared OpenAI key as Codex's API-key login. A login the person made themselves is never touched. */
function applyCodexKey(home: string, key: string | null): "applied" | "removed" | "skipped" | "none" {
  const dir = join(home, ".codex");
  const authPath = join(dir, "auth.json");
  const markerPath = join(dir, ".paseo-together-managed");
  const managed = existsSync(markerPath);
  if (key === null) {
    if (!managed) return "none";
    try { rmSync(authPath, { force: true }); rmSync(markerPath, { force: true }); } catch { return "none"; }
    return "removed";
  }
  if (existsSync(authPath) && !managed) return "skipped";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const next = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: key }) + "\n";
  let current = "";
  try { current = readFileSync(authPath, "utf8"); } catch { /* none yet */ }
  if (current !== next) writeAtomic(authPath, next);
  if (!managed) writeFileSync(markerPath, "managed by Paseo Together; delete this file to keep the login as your own\n", { mode: 0o600 });
  return "applied";
}
