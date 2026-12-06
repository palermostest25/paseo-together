import { spawn } from "node:child_process";
import { buildBackendEnv } from "./env.ts";

export interface GhStatus {
  connected: boolean;
  login?: string;
  host: string;
}

const GH = process.env.PT_GH_BIN ?? "/usr/bin/gh";

export function runGh(args: string[], env: Record<string, string>, input?: string, timeoutMs = 20_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(GH, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d: Buffer) => (stdout += d));
    p.stderr.on("data", (d: Buffer) => (stderr += d));
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    p.on("error", () => resolve({ code: 127, stdout, stderr }));
    // The child may exit without reading stdin; an unhandled EPIPE here would crash the whole worker.
    p.stdin.on("error", () => {});
    p.stdin.end(input ?? "");
  });
}

/** Verified status: an authenticated GitHub API call as THIS backend's identity. Never returns the token. */
export async function ghStatus(home: string): Promise<GhStatus> {
  const env = buildBackendEnv(home);
  const r = await runGh(["api", "user", "--jq", ".login"], env);
  const login = r.stdout.trim();
  return r.code === 0 && /^[A-Za-z0-9-]{1,39}$/.test(login) ? { connected: true, login, host: "github.com" } : { connected: false, host: "github.com" };
}

export async function ghLogout(home: string): Promise<void> {
  await runGh(["auth", "logout", "--hostname", "github.com"], buildBackendEnv(home));
}

/** Parse the one-time code and URL out of `gh auth login --web` output. */
export function parseDeviceFlow(output: string): { code: string; url: string } | null {
  const code = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(output)?.[1];
  const url = /(https:\/\/github\.com\/login\/device)/.exec(output)?.[1] ?? "https://github.com/login/device";
  return code ? { code: code.toUpperCase(), url } : null;
}

export interface LoginAttempt {
  code: string;
  url: string;
  expiresAt: number;
  cancel(): void;
  done: Promise<boolean>;
}

/**
 * Run gh's own supported device/web flow in this backend's isolated config dir and surface the code+URL to the UI.
 * BROWSER=true prevents any browser launch on the server. The attempt is cancelable and times out after 15 minutes.
 */
export function ghStartLogin(home: string, timeoutMs = 15 * 60_000): Promise<LoginAttempt> {
  const env = buildBackendEnv(home, { BROWSER: "/bin/true", GH_PROMPT_DISABLED: "0" });
  delete (env as Record<string, string | undefined>).GH_PROMPT_DISABLED;
  const p = spawn(GH, ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--skip-ssh-key", "--scopes", "repo,read:org,workflow"], { env, stdio: ["pipe", "pipe", "pipe"] });
  p.stdin.on("error", () => {}); // gh may exit before we answer its prompt; never crash the worker on EPIPE
  let out = "";
  let settled = false;
  return new Promise((resolve, reject) => {
    const kill = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    const done = new Promise<boolean>((res) => p.on("close", (c) => { clearTimeout(kill); res(c === 0); }));
    const onData = (d: Buffer) => {
      out += d.toString();
      const parsed = parseDeviceFlow(out);
      if (parsed && !settled) {
        settled = true;
        try { p.stdin.write("\n"); } catch { /* ignore */ }
        resolve({ ...parsed, expiresAt: Date.now() + timeoutMs, cancel: () => p.kill("SIGTERM"), done });
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("error", (e) => { if (!settled) { settled = true; reject(e); } });
    p.on("close", () => { if (!settled) { settled = true; reject(new Error("gh exited before issuing a device code")); } });
    setTimeout(() => { if (!settled) { settled = true; p.kill("SIGKILL"); reject(new Error("timed out waiting for device code")); } }, 30_000);
  });
}

/** Wire git (inside this backend's HOME only) to use gh as credential helper. No token ever appears in a command line. */
export async function ghSetupGit(home: string): Promise<boolean> {
  return (await runGh(["auth", "setup-git", "--hostname", "github.com"], buildBackendEnv(home))).code === 0;
}

export async function setGitIdentity(home: string, name: string, email: string): Promise<void> {
  if (!/^[^\n\r\0]{1,100}$/.test(name) || !/^[^\s@\0]{1,100}@[^\s@\0]{1,100}$/.test(email)) throw new Error("invalid git identity");
  const env = buildBackendEnv(home);
  for (const args of [["config", "--global", "user.name", name], ["config", "--global", "user.email", email]]) {
    await new Promise<void>((resolve, reject) => {
      const p = spawn("/usr/bin/git", args, { env, stdio: "ignore" });
      p.on("close", (c) => (c === 0 ? resolve() : reject(new Error("git config failed"))));
      p.on("error", reject);
    });
  }
}
