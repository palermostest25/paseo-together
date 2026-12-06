import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

export const BACKEND_REF_RE = /^[a-z][a-z0-9-]{2,40}$/;

export interface Backend {
  url: string; // always http://127.0.0.1:<port>
  secretFile: string; // always <secretsRoot>/<ref>/daemon-secret (derived, never read from the registry)
}

/**
 * The registry file (written only by the privileged provisioner, never by a worker) maps backend_ref -> loopback port.
 * The gateway derives the secret path itself from a fixed root and the validated ref, so a corrupted or forged registry
 * entry can neither redirect traffic off-loopback nor make the gateway read an arbitrary file as a credential.
 */
export class BackendRegistry {
  private cache: { mtimeMs: number; data: Record<string, { port: number }> } | null = null;
  private secrets = new Map<string, { mtimeMs: number; value: string }>();
  private readonly file: string;
  private readonly secretsRoot: string;
  constructor(file: string, secretsRoot: string) {
    this.file = file;
    this.secretsRoot = secretsRoot;
  }

  resolve(ref: string): Backend | null {
    if (!BACKEND_REF_RE.test(ref)) return null;
    let st;
    try {
      st = statSync(this.file);
    } catch {
      return null;
    }
    if (!this.cache || this.cache.mtimeMs !== st.mtimeMs) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as { backends?: Record<string, { port: number }> };
        this.cache = { mtimeMs: st.mtimeMs, data: parsed.backends ?? {} };
      } catch {
        return null;
      }
    }
    const e = this.cache.data[ref];
    if (!e || !Number.isInteger(e.port) || e.port < 1024 || e.port > 65535) return null;
    return { url: `http://127.0.0.1:${e.port}`, secretFile: join(this.secretsRoot, ref, "daemon-secret") };
  }

  secret(b: Backend): string | null {
    try {
      const st = statSync(b.secretFile);
      const c = this.secrets.get(b.secretFile);
      if (c && c.mtimeMs === st.mtimeMs) return c.value;
      const value = readFileSync(b.secretFile, "utf8").trim();
      if (!value) return null;
      this.secrets.set(b.secretFile, { mtimeMs: st.mtimeMs, value });
      return value;
    } catch {
      return null;
    }
  }
}

/** Writes backend provisioning requests to a queue directory consumed by a privileged, validating helper. */
export class ProvisionQueue {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  request(ref: string, kind: "personal" | "shared", owner: string): void {
    if (!BACKEND_REF_RE.test(ref)) throw new Error("invalid backend ref");
    mkdirSync(this.dir, { recursive: true, mode: 0o770 });
    const tmp = join(this.dir, `.${ref}.tmp`);
    const final = join(this.dir, `${ref}.json`);
    if (existsSync(final)) return;
    writeFileSync(tmp, JSON.stringify({ ref, kind, owner, requestedAt: Date.now() }), { mode: 0o660 });
    renameSync(tmp, final);
  }
}
