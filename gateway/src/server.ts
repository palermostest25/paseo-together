import { ProjectIndex, relayTeamWebSocket, normRoot, type Viewer } from "./team.ts";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store, USERNAME_RE, type SessionRow, type UserRow } from "./store.ts";
import { getDummyHash, hashPassword, safeEqual, validatePasswordPolicy, verifyPassword } from "./crypto.ts";
import { can, type Action, type Principal, type SpaceInfo, type SpaceRole } from "./policy.ts";
import { FailureLimiter } from "./ratelimit.ts";
import { BackendRegistry, ProvisionQueue } from "./backends.ts";
import { WorkerHub } from "./workerctl.ts";
import { CredentialVault } from "./vault.ts";
import { CredentialService, hintOf, validateSecret } from "./credentials.ts";
import { LiveRegistry, isBlockedBackendPath, isSafeRequestTarget, hintFor, proxyHttp, proxyWebSocket, rejectWebSocket, type ConnectionHint } from "./proxy.ts";

export interface GatewayConfig {
  dbPath: string;
  listenHost: string;
  listenPort: number;
  publicUrl: string; // e.g. https://paseo.denby.dev
  allowedHosts: string[]; // hostnames (no port) accepted in Host/Origin
  cookieSecure: boolean;
  trustLoopbackProxy: boolean; // honor CF-Connecting-IP / X-Forwarded-For only when the TCP peer is loopback
  trustedProxies?: string[]; // ...or when the TCP peer is exactly one of these addresses (e.g. a cloudflared host on the LAN)
  backendsFile: string;
  secretsRoot: string;
  controlSocket: string;
  queueDir: string;
  portalDir?: string;
  sweepIntervalMs?: number;
  credentialsDir?: string; // private directory for team-credential secrets (default: <db dir>/credentials)
  credentialSyncMs?: number;
  teamUrl?: string; // team mode: everyone uses this one Paseo and sees only the projects shared with them
  teamCredentialFile?: string; // copy of that Paseo's local credential (kept fresh by paseo-together-team.path)
}

export function configFromEnv(env = process.env): GatewayConfig {
  const state = env.PT_STATE_DIR ?? "/var/lib/paseo-together/gateway";
  const publicUrl = env.PT_PUBLIC_URL ?? "http://127.0.0.1:18080";
  const [host, port] = (env.PT_LISTEN ?? "127.0.0.1:18080").split(/:(?=\d+$)/);
  return {
    dbPath: env.PT_DB ?? join(state, "gateway.db"),
    listenHost: host ?? "127.0.0.1",
    listenPort: Number(port ?? 18080),
    publicUrl,
    allowedHosts: (env.PT_ALLOWED_HOSTS ?? new URL(publicUrl).hostname).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    cookieSecure: env.PT_COOKIE_SECURE ? env.PT_COOKIE_SECURE === "1" : publicUrl.startsWith("https:"),
    trustLoopbackProxy: env.PT_TRUST_LOOPBACK_PROXY === "1",
    trustedProxies: (env.PT_TRUSTED_PROXIES ?? "").split(",").map((x) => x.trim().replace(/^::ffff:/, "")).filter(Boolean),
    backendsFile: env.PT_BACKENDS_FILE ?? "/var/lib/paseo-together/registry/backends.json",
    secretsRoot: env.PT_SECRETS_ROOT ?? "/var/lib/paseo-together/secrets",
    controlSocket: env.PT_CONTROL_SOCKET ?? "/run/paseo-together/gateway-control.sock",
    queueDir: env.PT_QUEUE_DIR ?? "/var/lib/paseo-together/provision-queue",
    teamUrl: env.PT_TEAM_URL || undefined,
    teamCredentialFile: env.PT_TEAM_CREDENTIAL ?? "/var/lib/paseo-together/team/local-credential",
    credentialsDir: env.PT_CREDENTIALS_DIR ?? join(env.PT_DB ? dirname(env.PT_DB) : state, "credentials"),
  };
}

const MAX_BODY = 64 * 1024;
const SAFE_METHODS = new Set(["GET", "HEAD"]);

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export interface Gateway {
  server: http.Server;
  store: Store;
  live: LiveRegistry;
  config: GatewayConfig;
  listen(): Promise<number>;
  close(): Promise<void>;
  sweep(): number;
  hub: WorkerHub;
  syncCredentials(): Promise<void>;
}

export function createGateway(config: GatewayConfig, deps: { store?: Store } = {}): Gateway {
  const store = deps.store ?? new Store(openDb(config.dbPath));
  const live = new LiveRegistry();
  const registry = new BackendRegistry(config.backendsFile, config.secretsRoot);
  const queue = new ProvisionQueue(config.queueDir);
  const hub = new WorkerHub(config.controlSocket, (ref) => { const b = registry.resolve(ref); return b ? registry.secret(b) : null; });
  const vault = new CredentialVault(config.credentialsDir ?? (config.dbPath === ":memory:" ? mkdtempSync(join(tmpdir(), "pt-vault-")) : join(dirname(config.dbPath), "credentials")));
  const creds = new CredentialService(store, vault, hub);
  hub.onConnect((ref) => void creds.syncRef(ref));
  const settle = (p: Promise<unknown>, ms = 4000) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  const loginIpLimiter = new FailureLimiter(30, 15 * 60_000, 15 * 60_000);
  const loginUserLimiter = new FailureLimiter(6, 15 * 60_000, 15 * 60_000);
  const tokenFailLimiter = new FailureLimiter(60, 15 * 60_000, 15 * 60_000);
  const cookieName = config.cookieSecure ? "__Host-pt_session" : "pt_session";
  const portalDir = config.portalDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "portal");
  const assets: Record<string, { type: string; body: Buffer }> = {};
  for (const [name, type] of [["portal.html", "text/html; charset=utf-8"], ["portal.js", "text/javascript; charset=utf-8"], ["portal.css", "text/css; charset=utf-8"], ["dock.js", "text/javascript; charset=utf-8"]] as const) {
    assets[name] = { type, body: readFileSync(join(portalDir, name)) };
  }
  const allowedHosts = new Set(config.allowedHosts);

  // ---------- helpers ----------
  const clientIp = (req: IncomingMessage): string => {
    const peer = req.socket.remoteAddress ?? "unknown";
    const loop = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
    const listed = (config.trustedProxies ?? []).includes(peer.replace(/^::ffff:/, ""));
    if ((config.trustLoopbackProxy && loop) || listed) {
      const cf = req.headers["cf-connecting-ip"];
      if (typeof cf === "string" && cf) return cf.trim().slice(0, 64);
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string" && xff) return (xff.split(",")[0] ?? peer).trim().slice(0, 64);
    }
    return peer;
  };
  const hostOk = (req: IncomingMessage): boolean => {
    const h = String(req.headers.host ?? "").toLowerCase();
    return allowedHosts.has(h.replace(/:\d+$/, ""));
  };
  const originOk = (req: IncomingMessage): boolean => {
    const o = req.headers.origin;
    if (typeof o !== "string" || !o) return false;
    try {
      const u = new URL(o);
      return u.host.toLowerCase() === String(req.headers.host ?? "").toLowerCase() && allowedHosts.has(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  };
  const securityHeaders = (res: ServerResponse): void => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "same-origin");
    res.setHeader("x-frame-options", "DENY");
    if (config.cookieSecure) res.setHeader("strict-transport-security", "max-age=31536000");
  };
  const sendJson = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}): void => {
    const data = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(data), ...extra });
    res.end(data);
  };
  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const ct = String(req.headers["content-type"] ?? "");
      if (!ct.toLowerCase().startsWith("application/json")) return reject(new HttpError(415, "Content-Type must be application/json"));
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, "Request too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error();
          resolve(v as Record<string, unknown>);
        } catch {
          reject(new HttpError(400, "Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  const setCookie = (token: string, maxAgeSec: number): string =>
    `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${config.cookieSecure ? "; Secure" : ""}`;

  interface Auth {
    user: UserRow;
    session: SessionRow;
    token: string;
  }
  const authenticate = (req: IncomingMessage): Auth | null => {
    const token = parseCookies(req.headers.cookie)[cookieName];
    if (!token || token.length > 200) return null;
    const r = store.resolveSession(token);
    return r ? { ...r, token } : null;
  };
  const principal = (u: UserRow): Principal => ({ userId: u.id, role: u.role, disabled: u.disabled });
  const spaceInfo = (s: { id: number; kind: "personal" | "shared"; ownerUserId: number; archived: boolean }): SpaceInfo => ({ id: s.id, kind: s.kind, ownerUserId: s.ownerUserId, archived: s.archived });
  /** Authorize or throw 404 (do not reveal that a space the caller can't access exists). */
  const requireSpace = (user: UserRow, spaceId: number, action: Action) => {
    const space = Number.isInteger(spaceId) ? store.getSpace(spaceId) : null;
    if (!space) throw new HttpError(404, "Not found");
    const role = store.membershipRole(space.id, user.id);
    if (!can(principal(user), spaceInfo(space), role, action)) {
      // Members who can see the space get an honest 403; everyone else gets 404 so existence is not revealed.
      const visible = role !== null && can(principal(user), spaceInfo(space), role, "space.use");
      throw new HttpError(visible ? 403 : 404, visible ? "You do not have permission to do that." : "Not found");
    }
    return { space, role };
  };
  const requireAdmin = (a: Auth): void => {
    if (a.user.role !== "admin") throw new HttpError(403, "Administrator only");
  };
  const str = (v: unknown, max: number): string => {
    if (typeof v !== "string") throw new HttpError(400, "Invalid input");
    const t = v.trim();
    if (!t || t.length > max) throw new HttpError(400, "Invalid input");
    return t;
  };
  const newUserBackendRef = (): string => `u-${randomBytes(5).toString("hex")}`;
  const newSharedBackendRef = (): string => `s-${randomBytes(5).toString("hex")}`;

  /** Bearer credential as presented by Paseo clients: `Authorization: Bearer` or a `paseo.bearer.<token>` subprotocol. */
  const bearerOf = (req: IncomingMessage): { token: string | null; protocol: string | undefined } => {
    const protocol = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).find((p) => p.startsWith("paseo.bearer."));
    const h = req.headers.authorization;
    const m = typeof h === "string" ? /^Bearer\s+(\S{1,200})$/i.exec(h) : null;
    return { token: m?.[1] ?? (protocol ? protocol.split(".").slice(2).join(".").slice(0, 200) : null), protocol };
  };
  type TokenAuth = { tokenId: number; user: UserRow; spaceId: number };
  /** Authenticate an app password. Returns null for any failure (counted per client IP). */
  const tokenAuth = (req: IncomingMessage, token: string | null): TokenAuth | null => {
    if (!token || !token.startsWith("pt_")) return null;
    const ip = clientIp(req);
    if (tokenFailLimiter.retryAfter(`ip:${ip}`) > 0) return null;
    const row = store.resolveAppToken(token);
    const user = row ? store.getUser(row.userId) : null;
    const space = row ? store.getSpace(row.spaceId) : null;
    if (!row || !user || !space || user.disabled || user.mustChangePassword || !can(principal(user), spaceInfo(space), store.membershipRole(space.id, user.id), "space.use")) {
      tokenFailLimiter.fail(`ip:${ip}`);
      return null;
    }
    return { tokenId: row.id, user, spaceId: space.id };
  };
  /** Cross-origin access for bearer-authenticated callers (app.paseo.sh, native webviews). No cookies, so no ambient authority. */
  const bearerCors = (req: IncomingMessage, res: ServerResponse): void => {
    const o = req.headers.origin;
    res.setHeader("access-control-allow-origin", typeof o === "string" && o ? o : "*");
    res.setHeader("vary", "Origin");
  };
  const targetForSpace = (spaceId: number) => {
    const space = store.getSpace(spaceId);
    const backend = space ? registry.resolve(space.backendRef) : null;
    const secret = backend ? registry.secret(backend) : null;
    return backend && secret ? { backend, secret } : null;
  };

  // ---------- team mode ----------
  const team = config.teamUrl ? { url: config.teamUrl, index: new ProjectIndex() } : null;
  const teamCredential = (): string | null => {
    try { return readFileSync(config.teamCredentialFile ?? "", "utf8").trim() || null; } catch { return null; }
  };
  const canSeeProject = (userId: number, root: string): boolean => {
    const members = store.projectMembers(root);
    return members.length ? members.includes(userId) : userId === store.ownerUserId();
  };
  const viewerFor = (userId: number): Viewer => ({ isOwner: () => userId === store.ownerUserId(), canSee: (root) => canSeeProject(userId, root) });
  const teamRelay = (req: IncomingMessage, socket: Duplex, head: Buffer, meta: { sessionId: number | null; tokenId: number | null; userId: number }, echoProtocol?: string): void =>
    relayTeamWebSocket(req, socket, head, {
      url: team!.url, credential: teamCredential, index: team!.index, viewer: viewerFor(meta.userId), live, meta: { ...meta, spaceId: 0 }, echoProtocol,
      claim: (root) => { if (!store.projectMembers(root).length) { store.setProjectMembers(root, [meta.userId]); store.audit(meta.userId, "project.created", root, null); } },
    });
  const teamHttp = (req: IncomingMessage, res: ServerResponse, opts: { dock?: boolean; hint?: ConnectionHint } = {}): void =>
    proxyHttp(req, res, { url: team!.url }, (req.url ?? "").split("?")[0] === "/api/status" ? teamCredential() : null, opts);

  const closeLive = (pred: (c: { sessionId: number | null; tokenId: number | null; userId: number; spaceId: number }) => boolean, reason: string): void => {
    live.closeWhere(pred, reason);
  };

  // ---------- portal JSON API ----------
  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.slice("/_pt/api".length);
    const method = req.method ?? "GET";
    const ip = clientIp(req);

    if (method === "POST" && path === "/login") {
      if (!originOk(req)) throw new HttpError(403, "Bad origin");
      const body = await readJson(req);
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase().slice(0, 64) : "";
      const password = typeof body.password === "string" ? body.password : "";
      const wait = Math.max(loginIpLimiter.retryAfter(`ip:${ip}`), loginUserLimiter.retryAfter(`u:${username}`));
      if (wait > 0) {
        store.audit(null, "login.rate_limited", username.slice(0, 24), ip);
        return sendJson(res, 429, { error: "Too many attempts. Try again later." }, { "retry-after": String(Math.ceil(wait / 1000)) });
      }
      const user = USERNAME_RE.test(username) ? store.getUserByName(username) : null;
      const ok = await verifyPassword(password, user ? user.passwordHash : await getDummyHash());
      if (!user || !ok || user.disabled) {
        loginIpLimiter.fail(`ip:${ip}`);
        loginUserLimiter.fail(`u:${username}`);
        store.audit(user?.id ?? null, "login.failed", user ? user.username : null, ip);
        return sendJson(res, 401, { error: "Incorrect username or password." });
      }
      loginIpLimiter.success(`ip:${ip}`);
      loginUserLimiter.success(`u:${username}`);
      const { token, row } = store.createSession(user.id, String(req.headers["user-agent"] ?? ""));
      store.audit(user.id, "login.ok", user.username, ip, { session: row.id });
      return sendJson(res, 200, { ok: true, csrf: row.csrfToken, mustChangePassword: user.mustChangePassword }, { "set-cookie": setCookie(token, 30 * 24 * 3600) });
    }

    if (method === "GET" && path === "/csrf-probe") return sendJson(res, 200, { ok: true });

    const a = authenticate(req);
    if (!a) return sendJson(res, 401, { error: "Not signed in." });

    if (!SAFE_METHODS.has(method)) {
      if (!originOk(req)) throw new HttpError(403, "Bad origin");
      const h = req.headers["x-pt-csrf"];
      if (typeof h !== "string" || !safeEqual(h, a.session.csrfToken)) throw new HttpError(403, "CSRF check failed");
    }

    if (method === "POST" && path === "/logout") {
      store.revokeSessionByToken(a.token);
      closeLive((c) => c.sessionId === a.session.id, "signed out");
      store.audit(a.user.id, "logout", a.user.username, ip);
      return sendJson(res, 200, { ok: true }, { "set-cookie": setCookie("", 0) });
    }

    if (method === "GET" && path === "/me") {
      const spaces = store.listSpacesFor(a.user.id).map(({ space, role }) => ({
        id: space.id,
        name: space.name,
        kind: space.kind,
        role,
        ready: !!(registry.resolve(space.backendRef) && registry.secret(registry.resolve(space.backendRef)!)),
        owner: store.getUser(space.ownerUserId)?.username ?? "",
        active: a.session.activeSpaceId === space.id,
      }));
      return sendJson(res, 200, {
        user: { id: a.user.id, username: a.user.username, displayName: a.user.displayName, role: a.user.role },
        csrf: a.session.csrfToken,
        mustChangePassword: a.user.mustChangePassword,
        sharedLogins: store.credentialsForUser(a.user.id).map((c) => ({ name: c.name, kind: c.kind })),
        team: !!team,
        spaces,
      });
    }

    if (method === "POST" && path === "/password") {
      const b = await readJson(req);
      const cur = typeof b.current === "string" ? b.current : "";
      const next = typeof b.next === "string" ? b.next : "";
      if (!(await verifyPassword(cur, a.user.passwordHash))) return sendJson(res, 403, { error: "Current password is incorrect." });
      const bad = validatePasswordPolicy(next);
      if (bad) return sendJson(res, 400, { error: bad });
      store.setPassword(a.user.id, await hashPassword(next), false);
      const revoked = store.revokeUserSessions(a.user.id, a.session.id);
      closeLive((c) => c.sessionId !== null && revoked.includes(c.sessionId), "password changed");
      store.audit(a.user.id, "password.changed", a.user.username, ip, { revokedSessions: revoked.length });
      return sendJson(res, 200, { ok: true, revokedOtherSessions: revoked.length });
    }

    if (a.user.mustChangePassword) throw new HttpError(403, "You must change your password first.");

    if (method === "GET" && path === "/sessions") return sendJson(res, 200, { sessions: store.listSessions(a.user.id).map((s) => ({ ...s, current: s.id === a.session.id })) });
    if (method === "POST" && path === "/sessions/revoke-others") {
      const revoked = store.revokeUserSessions(a.user.id, a.session.id);
      closeLive((c) => c.sessionId !== null && revoked.includes(c.sessionId), "session revoked");
      store.audit(a.user.id, "sessions.revoke_others", a.user.username, ip, { count: revoked.length });
      return sendJson(res, 200, { ok: true, revoked: revoked.length });
    }

    // ---- app passwords for native apps / app.paseo.sh (bound to one space; shown once; revocable) ----
    if (path === "/app-tokens" && method === "GET") return sendJson(res, 200, { tokens: store.listAppTokens(a.user.id) });
    if (path === "/app-tokens" && method === "POST") {
      const b = await readJson(req);
      const { space } = requireSpace(a.user, Number(b.spaceId), "space.use");
      if (store.countAppTokens(a.user.id) >= 20) throw new HttpError(409, "Too many app passwords. Revoke some first.");
      const label = str(b.label, 60);
      const { token, id } = store.createAppToken(a.user.id, space.id, label);
      store.audit(a.user.id, "apptoken.created", `${id}:${space.id}`, ip);
      return sendJson(res, 201, { id, token, host: new URL(config.publicUrl).host });
    }
    const mt = /^\/app-tokens\/(\d+)$/.exec(path);
    if (mt && method === "DELETE") {
      const id = Number(mt[1]);
      if (!store.revokeAppToken(a.user.id, id)) throw new HttpError(404, "Not found");
      closeLive((c) => c.tokenId === id, "app password revoked");
      store.audit(a.user.id, "apptoken.revoked", String(id), ip);
      return sendJson(res, 200, { ok: true });
    }

    // ---- GitHub (per user; ALWAYS the caller's own personal backend, never the active/shared space) ----
    if (path.startsWith("/github")) {
      const mine = store.personalSpaceOf(a.user.id);
      if (!mine) throw new HttpError(404, "Not found");
      const call = async (payload: Record<string, unknown>) => {
        try { return await hub.call(mine.backendRef, payload); } catch { throw new HttpError(503, "Your environment is not ready yet."); }
      };
      if (method === "GET" && path === "/github") return sendJson(res, 200, await call({ op: "gh.status" }));
      if (method === "POST" && path === "/github/login") { store.audit(a.user.id, "github.login.start", null, ip); return sendJson(res, 200, await call({ op: "gh.login.start" })); }
      if (method === "POST" && path === "/github/cancel") return sendJson(res, 200, await call({ op: "gh.login.cancel" }));
      if (method === "POST" && path === "/github/logout") { store.audit(a.user.id, "github.logout", null, ip); return sendJson(res, 200, await call({ op: "gh.logout" })); }
      if (method === "POST" && path === "/github/identity") {
        const b = await readJson(req);
        const r = await call({ op: "git.identity", name: str(b.name, 100), email: str(b.email, 200) });
        if (r.error) throw new HttpError(400, "Invalid git identity.");
        store.audit(a.user.id, "github.identity", null, ip);
        return sendJson(res, 200, { ok: true });
      }
    }

    // ---- team mode: projects and who they are shared with ----
    if (path === "/team" && method === "GET") {
      if (!team) return sendJson(res, 200, { enabled: false });
      const viewer = viewerFor(a.user.id);
      const current = team.index.rootOfWorkspace(url.searchParams.get("workspace") ?? "") ?? null;
      return sendJson(res, 200, {
        enabled: true,
        me: a.user.id,
        owner: store.ownerUserId(),
        people: store.listUsers().filter((u) => !u.disabled).map((u) => ({ id: u.id, username: u.username, displayName: u.displayName })),
        current: current && viewer.canSee(current) ? current : null,
        projects: team.index.list().filter((p) => viewer.canSee(p.root)).map((p) => {
          const members = store.projectMembers(p.root);
          return { ...p, members: members.length ? members : [store.ownerUserId()] };
        }),
      });
    }
    if (path === "/team/share" && method === "POST") {
      if (!team) throw new HttpError(404, "Not found");
      const b = await readJson(req);
      const root = normRoot(str(b.root, 4096));
      if (!team.index.hasRoot(root) || !canSeeProject(a.user.id, root)) throw new HttpError(404, "No such project.");
      if (!Array.isArray(b.userIds) || b.userIds.length > 50) throw new HttpError(400, "Invalid input");
      const next = [...new Set(b.userIds as unknown[])].map((x) => {
        const u = Number.isInteger(x) ? store.getUser(x as number) : null;
        if (!u) throw new HttpError(400, "Unknown person.");
        return u.id;
      });
      if (!next.length) throw new HttpError(400, "At least one person must keep the project.");
      const owner = store.ownerUserId();
      if (a.user.id !== owner && canSeeProject(owner, root) && !next.includes(owner)) throw new HttpError(403, "Only they can remove themselves from this project.");
      const before = store.listUsers().filter((u) => canSeeProject(u.id, root)).map((u) => u.id);
      store.setProjectMembers(root, next.length === 1 && next[0] === store.ownerUserId() ? [] : next);
      const changed = new Set(store.listUsers().filter((u) => canSeeProject(u.id, root) !== before.includes(u.id)).map((u) => u.id));
      store.audit(a.user.id, "project.shared", root, ip, { people: next.length });
      closeLive((c) => c.spaceId === 0 && changed.has(c.userId), "refresh"); // their Paseo reconnects and shows the new list
      return sendJson(res, 200, { ok: true });
    }

    // ---- spaces ----
    if (method === "POST" && path === "/spaces/open") {
      const b = await readJson(req);
      const { space } = requireSpace(a.user, Number(b.spaceId), "space.use");
      store.setActiveSpace(a.session.id, space.id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/spaces") {
      const b = await readJson(req);
      const name = str(b.name, 60);
      const ref = newSharedBackendRef();
      const space = store.createSharedSpace(name, a.user.id, ref);
      queue.request(ref, "shared", a.user.username);
      store.audit(a.user.id, "space.created", String(space.id), ip);
      return sendJson(res, 201, { id: space.id });
    }
    let m = /^\/spaces\/(\d+)\/members$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      if (method === "GET") {
        requireSpace(a.user, id, "space.members.read");
        return sendJson(res, 200, { members: store.listMembers(id) });
      }
      if (method === "POST") {
        const { space } = requireSpace(a.user, id, "space.members.manage");
        if (space.kind === "personal") throw new HttpError(400, "Personal spaces cannot be shared. Create a shared space instead.");
        const b = await readJson(req);
        const target = store.getUserByName(str(b.username, 24).toLowerCase());
        const role = b.role === "owner" ? "owner" : "editor";
        if (!target || target.disabled) throw new HttpError(404, "No such user.");
        store.addMember(space.id, target.id, role as SpaceRole, a.user.id);
        store.audit(a.user.id, "space.member_added", `${space.id}:${target.id}`, ip, { role });
        return sendJson(res, 200, { ok: true });
      }
    }
    m = /^\/spaces\/(\d+)\/members\/(\d+)$/.exec(path);
    if (m && method === "DELETE") {
      const id = Number(m[1]);
      const targetId = Number(m[2]);
      const selfLeave = targetId === a.user.id;
      const { space } = requireSpace(a.user, id, selfLeave ? "space.use" : "space.members.manage");
      if (space.kind === "personal") throw new HttpError(400, "Cannot change membership of a personal space.");
      try {
        if (!store.removeMember(space.id, targetId)) throw new HttpError(404, "Not a member.");
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, "A space must keep at least one owner.");
      }
      // Revocation is immediate: cut every live stream this user has on the space. New requests fail authorization.
      closeLive((c) => c.userId === targetId && c.spaceId === space.id, "access revoked");
      store.audit(a.user.id, "space.member_removed", `${space.id}:${targetId}`, ip);
      return sendJson(res, 200, { ok: true });
    }
    m = /^\/spaces\/(\d+)\/(rename|archive)$/.exec(path);
    if (m && method === "POST") {
      const id = Number(m[1]);
      if (m[2] === "rename") {
        const { space } = requireSpace(a.user, id, "space.rename");
        if (space.kind === "personal") throw new HttpError(400, "Personal spaces cannot be renamed.");
        store.renameSpace(space.id, str((await readJson(req)).name, 60));
      } else {
        const { space } = requireSpace(a.user, id, "space.archive");
        if (space.kind === "personal") throw new HttpError(400, "Personal spaces cannot be archived.");
        store.setArchived(space.id, true);
        closeLive((c) => c.spaceId === space.id, "space archived");
        store.audit(a.user.id, "space.archived", String(space.id), ip);
      }
      return sendJson(res, 200, { ok: true });
    }

    // ---- admin (management rights only; never grants access to space contents) ----
    if (path.startsWith("/admin/")) {
      requireAdmin(a);
      if (method === "GET" && path === "/admin/users") {
        const act = store.userActivity();
        return sendJson(res, 200, { users: store.listUsers().map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, disabled: u.disabled, mustChangePassword: u.mustChangePassword, lastSeenAt: act.get(u.id)?.lastSeenAt ?? null, openSessions: act.get(u.id)?.openSessions ?? 0 })) });
      }
      // ---- shared provider logins: admins decide who gets what; secrets are write-only ----
      if (path === "/admin/credentials" || /^\/admin\/credentials\/\d+$/.test(path)) {
        const idm = /^\/admin\/credentials\/(\d+)$/.exec(path);
        const view = (c: ReturnType<typeof store.listCredentials>[number]) => ({ id: c.id, name: c.name, kind: c.kind, hint: c.hint, everyone: c.everyone, userIds: c.userIds, delivery: creds.delivery(c) });
        const userIdsFrom = (v: unknown): number[] => {
          if (v === undefined) return [];
          if (!Array.isArray(v) || v.length > 500) throw new HttpError(400, "Bad list of people.");
          const out: number[] = [];
          for (const x of v) { if (!Number.isInteger(x) || !store.getUser(x as number)) throw new HttpError(400, "Unknown person in the list."); out.push(x as number); }
          return out;
        };
        const nameFrom = (v: unknown): string => {
          const n = typeof v === "string" ? v.trim() : "";
          if (n.length < 1 || n.length > 40 || /[\u0000-\u001f\u007f]/.test(n)) throw new HttpError(400, "Give it a name of 1-40 characters.");
          return n;
        };
        if (!idm && method === "GET") return sendJson(res, 200, { credentials: store.listCredentials().map(view) });
        if (!idm && method === "POST") {
          const b = await readJson(req);
          const kind = b.kind === "claude_token" || b.kind === "anthropic_api_key" || b.kind === "openai_api_key" ? b.kind : null;
          if (!kind) throw new HttpError(400, "Choose what kind of login this is.");
          const name = nameFrom(b.name);
          if (store.listCredentials().some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, "A shared login with that name already exists.");
          const v = validateSecret(kind, b.secret);
          if ("error" in v) throw new HttpError(400, v.error);
          const row = store.createCredential({ name, kind, hint: hintOf(v.secret), everyone: b.everyone === true, userIds: userIdsFrom(b.userIds), createdBy: a.user.id });
          try { vault.write(row.id, v.secret); } catch { store.deleteCredential(row.id); throw new HttpError(500, "Could not store the secret."); }
          store.audit(a.user.id, "credential.created", name, ip, { kind, everyone: row.everyone, people: row.userIds.length });
          await settle(creds.syncAll());
          return sendJson(res, 201, { credential: view(store.getCredential(row.id)!) });
        }
        const cred = idm ? store.getCredential(Number(idm[1])) : null;
        if (idm && !cred) throw new HttpError(404, "No such shared login.");
        if (idm && cred && method === "PUT") {
          const b = await readJson(req);
          const patch: { name?: string; everyone?: boolean; userIds?: number[]; hint?: string } = {};
          if (b.name !== undefined) {
            patch.name = nameFrom(b.name);
            if (store.listCredentials().some((c) => c.id !== cred.id && c.name.toLowerCase() === patch.name!.toLowerCase())) throw new HttpError(409, "A shared login with that name already exists.");
          }
          if (b.everyone !== undefined) patch.everyone = b.everyone === true;
          if (b.userIds !== undefined) patch.userIds = userIdsFrom(b.userIds);
          let rotated = false;
          if (b.secret !== undefined && b.secret !== "") {
            const v = validateSecret(cred.kind, b.secret);
            if ("error" in v) throw new HttpError(400, v.error);
            vault.write(cred.id, v.secret); patch.hint = hintOf(v.secret); rotated = true;
          }
          store.updateCredential(cred.id, patch);
          store.audit(a.user.id, "credential.updated", patch.name ?? cred.name, ip, { rotated, everyone: patch.everyone ?? cred.everyone, people: (patch.userIds ?? cred.userIds).length });
          await settle(creds.syncAll());
          return sendJson(res, 200, { credential: view(store.getCredential(cred.id)!) });
        }
        if (idm && cred && method === "DELETE") {
          store.deleteCredential(cred.id); vault.remove(cred.id);
          store.audit(a.user.id, "credential.deleted", cred.name, ip, { kind: cred.kind });
          await settle(creds.syncAll());
          return sendJson(res, 200, { ok: true });
        }
        throw new HttpError(405, "Method not allowed.");
      }
      if (method === "GET" && path === "/admin/audit") return sendJson(res, 200, { events: store.recentAudit(200) });
      if (method === "POST" && path === "/admin/users") {
        const b = await readJson(req);
        const username = str(b.username, 24).toLowerCase();
        if (!USERNAME_RE.test(username)) throw new HttpError(400, "Username must be 3-24 characters: lowercase letters, digits, - or _, starting with a letter.");
        if (store.getUserByName(username)) throw new HttpError(409, "That username is taken.");
        const temp = typeof b.password === "string" ? b.password : "";
        const bad = validatePasswordPolicy(temp);
        if (bad) throw new HttpError(400, bad);
        const role = b.role === "admin" ? "admin" : "member";
        const ref = newUserBackendRef();
        const { user } = store.createUser({ username, displayName: typeof b.displayName === "string" && b.displayName.trim() ? b.displayName.trim().slice(0, 60) : username, passwordHash: await hashPassword(temp), role, mustChangePassword: true, backendRef: ref });
        queue.request(ref, "personal", username);
        store.audit(a.user.id, "user.created", user.username, ip, { role });
        return sendJson(res, 201, { id: user.id });
      }
      m = /^\/admin\/users\/(\d+)\/role$/.exec(path);
      if (m && method === "POST") {
        const target = store.getUser(Number(m[1]));
        if (!target) throw new HttpError(404, "No such user.");
        const role = (await readJson(req)).role;
        if (role !== "admin" && role !== "member") throw new HttpError(400, "Role must be admin or member.");
        if (role === target.role) return sendJson(res, 200, { ok: true });
        // Admins manage accounts only; they get no access to anyone's projects. Keep at least one usable admin at all times.
        if (role === "member" && target.role === "admin" && !target.disabled && store.adminCount() <= 1) throw new HttpError(409, "There must always be at least one active administrator. Promote someone else first.");
        if (role === "admin" && target.disabled) throw new HttpError(409, "Enable this account before making it an administrator.");
        store.setRole(target.id, role);
        store.audit(a.user.id, role === "admin" ? "user.promoted" : "user.demoted", target.username, ip);
        return sendJson(res, 200, { ok: true });
      }
      m = /^\/admin\/users\/(\d+)\/(disable|enable|reset-password|revoke-sessions)$/.exec(path);
      if (m && method === "POST") {
        const target = store.getUser(Number(m[1]));
        if (!target) throw new HttpError(404, "No such user.");
        const act = m[2];
        if (act === "disable") {
          if (target.role === "admin" && store.adminCount() <= 1) throw new HttpError(409, "Cannot disable the last administrator.");
          if (target.id === a.user.id) throw new HttpError(409, "You cannot disable yourself.");
          store.setDisabled(target.id, true);
        } else if (act === "enable") store.setDisabled(target.id, false);
        else if (act === "reset-password") {
          const temp = (await readJson(req)).password;
          const bad = validatePasswordPolicy(typeof temp === "string" ? temp : "");
          if (bad) throw new HttpError(400, bad);
          store.setPassword(target.id, await hashPassword(temp as string), true);
        }
        if (act !== "enable") {
          store.revokeUserAppTokens(target.id);
          const revoked = store.revokeUserSessions(target.id);
          closeLive((c) => c.userId === target.id, "account changed");
          void revoked;
        }
        store.audit(a.user.id, `user.${act}`, target.username, ip);
        return sendJson(res, 200, { ok: true });
      }
    }

    throw new HttpError(404, "Not found");
  }

  // ---------- proxying ----------
  function backendFor(a: Auth): { backend: ReturnType<BackendRegistry["resolve"]> & object; secret: string; spaceId: number } | HttpError {
    if (a.user.mustChangePassword) return new HttpError(403, "Password change required");
    const spaceId = a.session.activeSpaceId;
    if (spaceId === null) return new HttpError(409, "No active space");
    let space;
    try {
      space = requireSpace(a.user, spaceId, "space.use").space;
    } catch {
      // stale active space (e.g. access revoked): fall back to the personal space instead of exposing anything
      const p = store.personalSpaceOf(a.user.id);
      store.setActiveSpace(a.session.id, p?.id ?? null);
      return new HttpError(403, "You no longer have access to that space");
    }
    const backend = registry.resolve(space.backendRef);
    const secret = backend ? registry.secret(backend) : null;
    if (!backend || !secret) return new HttpError(503, "This environment is still being prepared.");
    return { backend, secret, spaceId: space.id };
  }

  function serveAsset(res: ServerResponse, name: string): void {
    const a = assets[name]!;
    res.writeHead(200, {
      "content-type": a.type,
      "cache-control": "no-cache",
      "content-security-policy": "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    res.end(a.body);
  }

  const server = http.createServer((req, res) => {
    securityHeaders(res);
    void (async () => {
      try {
        if (!isSafeRequestTarget(req.url)) throw new HttpError(400, "Bad request");
        const url = new URL(req.url ?? "/", "http://x");
        if (url.pathname === "/_pt/healthz") return sendJson(res, 200, { ok: true });
        if (url.pathname === "/_pt/readyz") {
          store.userCount();
          return sendJson(res, 200, { ok: true });
        }
        if (!hostOk(req)) return sendJson(res, 421, { error: "Unknown host" });
        if (url.pathname.startsWith("/_pt/api/")) return await handleApi(req, res, url);
        if (url.pathname === "/_pt" || url.pathname === "/_pt/" || url.pathname === "/_pt/login") return serveAsset(res, "portal.html");
        if (url.pathname === "/_pt/portal.js") return serveAsset(res, "portal.js");
        if (url.pathname === "/_pt/portal.css") return serveAsset(res, "portal.css");
        if (url.pathname === "/_pt/dock.js") return serveAsset(res, "dock.js");
        if (url.pathname.startsWith("/_pt/")) throw new HttpError(404, "Not found");

        // CORS preflight for bearer-authenticated clients (preflights carry no credentials). Grants no cookie access.
        if (req.method === "OPTIONS") {
          bearerCors(req, res);
          res.writeHead(204, { "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "access-control-allow-headers": "authorization, content-type, x-requested-with", "access-control-max-age": "600" });
          return void res.end();
        }
        // Same unauthenticated liveness probe a Paseo daemon offers (apps call it before prompting for a password).
        if (url.pathname === "/api/health" && SAFE_METHODS.has(req.method ?? "")) {
          bearerCors(req, res);
          return sendJson(res, 200, { status: "ok", timestamp: new Date().toISOString() });
        }

        // Everything else belongs to a space's Paseo web UI / API.
        const a = authenticate(req);
        const wantsHtml = SAFE_METHODS.has(req.method ?? "") && String(req.headers.accept ?? "").includes("text/html");
        if (isBlockedBackendPath(req.url ?? "")) throw new HttpError(404, "Not found");
        if (!a) {
          const b = bearerOf(req);
          if (b.token) {
            // App password (native apps / app.paseo.sh): bound to ONE space, authorized on every request.
            const t = tokenAuth(req, b.token);
            if (!t) {
              bearerCors(req, res);
              return sendJson(res, 401, { error: "Unauthorized" });
            }
            bearerCors(req, res);
            if (team) return teamHttp(req, res);
            const target = targetForSpace(t.spaceId);
            if (!target) throw new HttpError(503, "This environment is still being prepared.");
            return proxyHttp(req, res, target.backend, target.secret);
          }
          // Browser navigation without a session: show the sign-in page right here (no redirect to /_pt/).
          if (wantsHtml) return serveAsset(res, "portal.html");
          return sendJson(res, 401, { error: "Not signed in." });
        }
        if (!SAFE_METHODS.has(req.method ?? "") && !originOk(req)) throw new HttpError(403, "Bad origin");
        const hint = wantsHtml ? hintFor(config.publicUrl, String(req.headers.host ?? "")) : undefined;
        if (team) {
          if (a.user.mustChangePassword) {
            if (wantsHtml) return serveAsset(res, "portal.html");
            throw new HttpError(403, "Choose your own password first.");
          }
          return teamHttp(req, res, { dock: wantsHtml, hint });
        }
        const target = backendFor(a);
        if (target instanceof HttpError) {
          if (wantsHtml) {
            res.writeHead(302, { location: "/_pt/" });
            return void res.end();
          }
          throw target;
        }
        proxyHttp(req, res, target.backend, target.secret, { dock: wantsHtml, hint: wantsHtml ? hintFor(config.publicUrl, String(req.headers.host ?? "")) : undefined }); // browser page loads: portal link + auto-connect hint
      } catch (e) {
        if (res.headersSent) return void res.destroy();
        if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
        console.error("[gateway] unhandled error:", e instanceof Error ? e.message : "unknown");
        sendJson(res, 500, { error: "Internal error" });
      }
    })();
  });

  const reject = (socket: Duplex, status: number, text: string): void => {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => {});
    try {
      if (!hostOk(req)) return reject(socket, 421, "Misdirected Request");
      if (!isSafeRequestTarget(req.url)) return reject(socket, 400, "Bad Request");
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname.startsWith("/_pt/") || isBlockedBackendPath(req.url ?? "")) return reject(socket, 404, "Not Found");
      const a = authenticate(req);
      if (a) {
        // Cookie session = ambient credential => same-origin is mandatory (browsers always send Origin on WebSocket).
        if (!originOk(req)) return reject(socket, 403, "Forbidden");
        if (team) {
          if (a.user.mustChangePassword) return reject(socket, 403, "Forbidden");
          return teamRelay(req, socket, head, { sessionId: a.session.id, tokenId: null, userId: a.user.id });
        }
        const target = backendFor(a);
        if (target instanceof HttpError) return reject(socket, target.status === 503 ? 503 : 403, "Forbidden");
        return proxyWebSocket(req, socket, head, target.backend, target.secret, live, { sessionId: a.session.id, tokenId: null, userId: a.user.id, spaceId: target.spaceId });
      }
      // No cookie session: an explicit app password (header or paseo.bearer subprotocol). Not ambient, so Origin is irrelevant.
      const b = bearerOf(req);
      const t = tokenAuth(req, b.token);
      if (t) {
        if (team) return teamRelay(req, socket, head, { sessionId: null, tokenId: t.tokenId, userId: t.user.id }, b.protocol);
        const target = targetForSpace(t.spaceId);
        if (!target) return reject(socket, 503, "Service Unavailable");
        return proxyWebSocket(req, socket, head, target.backend, target.secret, live, { sessionId: null, tokenId: t.tokenId, userId: t.user.id, spaceId: t.spaceId }, b.protocol);
      }
      // Behave like a password-protected daemon so Paseo apps show their password prompt.
      rejectWebSocket(req, socket, head, b.token ? "incorrect_password" : "password_required", b.protocol);
    } catch {
      reject(socket, 500, "Internal Server Error");
    }
  });

  /** Re-authorize every live stream; closes any whose session/membership/space state changed (even if changed out-of-process). */
  function sweep(): number {
    return live.closeWhere((c) => {
      const s = c.sessionId !== null ? store.isSessionLive(c.sessionId) : c.tokenId !== null ? store.isTokenLive(c.tokenId) : null;
      if (!s) return true;
      if (c.spaceId === 0) return !team || store.getUser(s.userId)?.disabled !== false; // team-mode stream: the account just has to be active
      const space = store.getSpace(c.spaceId);
      const user = store.getUser(s.userId);
      if (!space || !user) return true;
      return !can(principal(user), spaceInfo(space), store.membershipRole(space.id, user.id), "space.use");
    }, "access changed");
  }
  const sweeper = setInterval(sweep, config.sweepIntervalMs ?? 5000);
  sweeper.unref();
  const credTimer = setInterval(() => void creds.syncAll(), config.credentialSyncMs ?? 300_000);
  credTimer.unref();

  return {
    server,
    store,
    live,
    config,
    sweep,
    hub,
    syncCredentials: () => creds.syncAll(),
    listen: async () => {
      await hub.listen();
      return new Promise((resolve) => {
        server.listen(config.listenPort, config.listenHost, () => resolve((server.address() as { port: number }).port));
      });
    },
    close: () =>
      new Promise((resolve) => {
        clearInterval(sweeper);
        clearInterval(credTimer);
        hub.close();
        live.closeWhere(() => true, "shutdown");
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// Run as a program only when executed directly. Compare REAL paths: systemd starts us through the
// /opt/paseo-together/current symlink, so argv[1] != import.meta.url's resolved path (this bug once made the service exit 0 silently).
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const cfg = configFromEnv();
  const gw = createGateway(cfg);
  void gw.listen().then((p) => console.log(`[gateway] listening on ${cfg.listenHost}:${p}`));
  const stop = () => void gw.close().then(() => process.exit(0));
  process.on("SIGHUP", () => void gw.syncCredentials());
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
