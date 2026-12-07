import type { CredentialKind, CredentialRow, Store } from "./store.ts";
import type { CredentialVault } from "./vault.ts";
import type { WorkerHub } from "./workerctl.ts";

/** Which environment variable Claude Code reads for each kind of shared login. */
export const ENV_FOR_KIND: Record<CredentialKind, string> = { claude_token: "CLAUDE_CODE_OAUTH_TOKEN", anthropic_api_key: "ANTHROPIC_API_KEY", openai_api_key: "CODEX_API_KEY" };
const SECRET_RE = /^[A-Za-z0-9._~+\-/=]+$/;

export function validateSecret(kind: CredentialKind, raw: unknown): { secret: string } | { error: string } {
  if (typeof raw !== "string") return { error: "Paste the token or key." };
  const secret = raw.trim();
  if (secret.length < 20 || secret.length > 2048 || !SECRET_RE.test(secret)) return { error: "That does not look like a valid token: it must be one unbroken string with no spaces or quotes." };
  if (kind === "openai_api_key") return secret.startsWith("sk-") && !secret.startsWith("sk-ant-") ? { secret } : { error: "An OpenAI API key starts with sk-. Create one at platform.openai.com/api-keys." };
  if (!secret.startsWith("sk-ant-")) return { error: kind === "claude_token" ? "A Claude token starts with sk-ant-. Run `claude setup-token` and paste what it prints." : "An Anthropic API key starts with sk-ant-." };
  return { secret };
}
/** A short, non-reversible label so admins can tell credentials apart. Never enough to use. */
export function hintOf(secret: string): string {
  return `${secret.slice(0, 11)}…${secret.slice(-4)}`;
}

interface SyncState { ok: boolean; at: number; ids: number[]; error?: string }

/**
 * Pushes each space owner's entitled credentials into that space's environment through the control channel.
 * A space receives ITS OWNER's credentials (so a shared space uses the creator's). Nothing is sent to workers that are not connected;
 * they are brought up to date the moment they connect, and everything is re-asserted periodically.
 */
export class CredentialService {
  private readonly store: Store;
  private readonly vault: CredentialVault;
  private readonly hub: WorkerHub;
  private readonly state = new Map<string, SyncState>();
  private readonly chain = new Map<string, Promise<void>>();
  constructor(store: Store, vault: CredentialVault, hub: WorkerHub) {
    this.store = store;
    this.vault = vault;
    this.hub = hub;
  }

  /** The env a given person's space should carry, and which credentials it came from. Oldest credential of each kind wins. */
  desiredFor(userId: number): { env: Record<string, string>; ids: number[] } {
    const env: Record<string, string> = {};
    const ids: number[] = [];
    for (const c of this.store.credentialsForUser(userId)) {
      const key = ENV_FOR_KIND[c.kind];
      if (key in env) continue;
      const secret = this.vault.read(c.id);
      if (!secret) continue;
      env[key] = secret.trim();
      ids.push(c.id);
    }
    return { env, ids };
  }

  syncRef(ref: string): Promise<void> {
    const next = (this.chain.get(ref) ?? Promise.resolve()).then(() => this.doSync(ref)).catch(() => {});
    this.chain.set(ref, next);
    void next.finally(() => { if (this.chain.get(ref) === next) this.chain.delete(ref); });
    return next;
  }
  async syncAll(): Promise<void> {
    await Promise.all(this.store.listLiveSpaces().filter((s) => this.hub.isConnected(s.backendRef)).map((s) => this.syncRef(s.backendRef)));
  }
  private async doSync(ref: string): Promise<void> {
    const space = this.store.listLiveSpaces().find((s) => s.backendRef === ref);
    if (!space || !this.hub.isConnected(ref)) { this.state.delete(ref); return; }
    const { env, ids } = this.desiredFor(space.ownerUserId);
    try {
      const r = await this.hub.call(ref, { op: "cred.apply", env }, 15_000);
      this.state.set(ref, r.ok === true ? { ok: true, at: Date.now(), ids } : { ok: false, at: Date.now(), ids: [], error: "the environment refused the update" });
    } catch {
      this.state.set(ref, { ok: false, at: Date.now(), ids: [], error: "the environment did not respond" });
    }
  }

  /** How many environments have this credential applied / are waiting / failed (counts only; no names or secrets). */
  delivery(c: CredentialRow): { ok: number; pending: number; failed: number } {
    const out = { ok: 0, pending: 0, failed: 0 };
    for (const s of this.store.listLiveSpaces()) {
      if (!(c.everyone || c.userIds.includes(s.ownerUserId))) continue;
      const st = this.state.get(s.backendRef);
      if (st && st.ok && st.ids.includes(c.id)) out.ok++;
      else if (st && !st.ok) out.failed++;
      else out.pending++;
    }
    return out;
  }
}
