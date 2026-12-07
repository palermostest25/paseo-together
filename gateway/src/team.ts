// "Team mode": everyone uses ONE Paseo (all projects, chats and provider logins), and each account only sees the projects
// shared with it. The gateway sits on the WebSocket and filters what the daemon lists and pushes.
// This prevents ACCIDENTS (seeing or typing into someone else's project); it is not a security boundary: anyone in the team
// can run agents and terminals on the machine.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import type { LiveRegistry } from "./proxy.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
export const normRoot = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** What a protocol object points at: a project (by root folder), something we cannot place, or nothing project-related. */
export type Ref = { root: string } | "unknown" | null;

/** Remembers which project every project id, workspace and chat belongs to, learned from the daemon's own messages. */
export class ProjectIndex {
  private readonly names = new Map<string, string>(); // root -> display name
  private readonly projects = new Map<string, string>(); // projectId -> root
  private readonly workspaces = new Map<string, string>(); // workspaceId -> root
  private readonly dirs = new Map<string, string>(); // workspace directory (e.g. a worktree) -> root
  private readonly agents = new Map<string, string>(); // agentId -> root

  list(): { root: string; name: string }[] {
    return [...this.names].map(([root, name]) => ({ root, name })).sort((a, b) => a.name.localeCompare(b.name));
  }
  hasRoot(root: string): boolean {
    return this.names.has(normRoot(root));
  }
  rootOfWorkspace(id: string): string | undefined {
    return this.workspaces.get(id);
  }
  /** The project that contains a path (longest match wins, so nested projects stay separate). */
  rootOfPath(path: string): string | undefined {
    const p = normRoot(path);
    let best: string | undefined;
    let len = -1;
    for (const [dir, root] of [...this.dirs, ...[...this.names.keys()].map((r) => [r, r] as [string, string])]) {
      if ((p === dir || p.startsWith(dir + "/")) && dir.length > len) {
        best = root;
        len = dir.length;
      }
    }
    return best;
  }
  /** Returns the project roots seen for the first time. */
  learn(o: unknown): string[] {
    const fresh: string[] = [];
    if (!isObj(o)) return fresh;
    const rootPath = str(o.projectRootPath) ?? (str(o.projectId) ? str(o.rootPath) : undefined);
    if (rootPath) {
      const root = normRoot(rootPath);
      if (!this.names.has(root)) fresh.push(root);
      this.names.set(root, str(o.projectCustomName) ?? str(o.projectDisplayName) ?? this.names.get(root) ?? root.split("/").pop() ?? root);
      const pid = str(o.projectId);
      if (pid) this.projects.set(pid, root);
      const id = str(o.id);
      if (id && str(o.workspaceDirectory)) {
        this.workspaces.set(id, root);
        this.dirs.set(normRoot(o.workspaceDirectory as string), root);
      }
    }
    const agentId = str(o.agentId) ?? (str(o.provider) && str(o.cwd) ? str(o.id) : undefined);
    if (agentId) {
      const root = (str(o.workspaceId) ? this.workspaces.get(o.workspaceId as string) : undefined) ?? (str(o.cwd) ? this.rootOfPath(o.cwd as string) : undefined);
      if (root) this.agents.set(agentId, root);
    }
    return fresh;
  }
  /** Resolve one object's own ids (not its children). `paths` controls whether a bare cwd counts. */
  refOf(o: unknown, paths = true): Ref {
    if (!isObj(o)) return null;
    if (str(o.projectRootPath)) return { root: normRoot(o.projectRootPath as string) };
    let referenced = false;
    const lookups: [string | undefined, Map<string, string>][] = [
      [str(o.workspaceId) ?? (str(o.id)?.startsWith("wks_") ? str(o.id) : undefined), this.workspaces],
      [str(o.projectId), this.projects],
      [str(o.agentId) ?? (str(o.provider) && str(o.cwd) ? str(o.id) : undefined), this.agents],
    ];
    for (const [id, map] of lookups) {
      if (!id) continue;
      referenced = true;
      const root = map.get(id);
      if (root) return { root };
    }
    const cwd = paths ? str(o.cwd) ?? str(o.workspaceDirectory) : undefined;
    if (cwd) {
      const root = this.rootOfPath(cwd);
      return root ? { root } : "unknown";
    }
    return referenced ? "unknown" : null;
  }
  /** Resolve a list element or push payload, looking at the wrappers the protocol uses ({agent}, {workspace}, {project}, {target}). */
  refDeep(o: unknown): Ref {
    if (!isObj(o)) return null;
    const target = isObj(o.target) ? o.target : undefined;
    const refs = [o.workspace, o.agent, o.project, target, target?.config, o].map((x) => this.refOf(x));
    return refs.find((r): r is { root: string } => isObj(r)) ?? (refs.includes("unknown") ? "unknown" : null);
  }
}

export interface Viewer {
  isOwner: () => boolean;
  canSee: (root: string) => boolean;
}
const visible = (v: Viewer, ref: Ref): boolean => (ref === null ? true : ref === "unknown" ? v.isOwner() : v.canSee(ref.root));

const LIST_KEYS = ["entries", "emptyProjects", "projects", "workspaces", "agents", "terminals", "schedules"];

/** Daemon -> client. Returns the message to deliver (possibly trimmed) or null to drop it. */
export function filterOutbound(message: Obj, index: ProjectIndex, viewer: Viewer, onNewProject?: (root: string) => void): Obj | null {
  const type = str(message.type) ?? "";
  const payload = isObj(message.payload) ? message.payload : message;
  // learn first (projects/workspaces before chats), so everything in this message can be placed
  const items: unknown[] = [payload, payload.project, payload.workspace];
  for (const k of LIST_KEYS) if (Array.isArray(payload[k])) for (const e of payload[k] as unknown[]) items.push(e, isObj(e) ? e.project : undefined, isObj(e) ? e.workspace : undefined);
  items.push(payload.agent);
  for (const k of LIST_KEYS) if (Array.isArray(payload[k])) for (const e of payload[k] as unknown[]) if (isObj(e)) items.push(e.agent);
  for (const o of items) for (const root of index.learn(o)) onNewProject?.(root);

  const out: Obj = { ...payload };
  for (const k of LIST_KEYS) if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).filter((e) => visible(viewer, index.refDeep(e)));

  const isResponse = typeof payload.requestId === "string" && !type.endsWith("update");
  if (isResponse) {
    for (const k of ["workspace", "agent", "project"]) {
      if (isObj(out[k]) && !visible(viewer, index.refDeep(out[k]))) {
        out[k] = null;
        out.error = out.error ?? "That belongs to a project that is not shared with you.";
      }
    }
  } else {
    // pushes about one thing: drop them entirely if it is hidden. Provider/model status is machine-wide, never hide it.
    const machineWide = /provider|server_info|daemon_config/i.test(type) && !str(payload.agentId);
    if (!machineWide && !visible(viewer, index.refDeep(payload))) return null;
  }
  return isObj(message.payload) ? { ...message, payload: out } : out;
}

const CREATE_TYPES = new Set(["open_project_request", "project.add.request", "workspace.create.request", "project.create_directory.request", "project.github.clone.request", "create_paseo_worktree_request"]);

/** The folder a "make a project" request is about, when it says. */
export function createPath(m: Obj): string | undefined {
  const source = isObj(m.source) ? m.source : undefined;
  const parent = str(m.parentPath) ?? str(m.parentDirectory);
  const p = str(m.cwd) ?? str(source?.path) ?? str(source?.cwd) ?? str(m.path) ?? (parent && str(m.name) ? `${normRoot(parent)}/${m.name as string}` : undefined);
  return p?.startsWith("/") ? normRoot(p) : undefined;
}

/** Client -> daemon. Returns an error text when the request targets a project the viewer was not given. */
export function checkInbound(m: Obj, index: ProjectIndex, viewer: Viewer): string | null {
  const ref = index.refOf({ agentId: m.agentId, workspaceId: m.workspaceId, projectId: m.projectId }, false);
  if (isObj(ref) && !viewer.canSee(ref.root)) return "That project is not shared with you.";
  if (CREATE_TYPES.has(str(m.type) ?? "")) {
    const path = createPath(m);
    if (path && index.hasRoot(path) && !viewer.canSee(path)) return "That folder is someone else's project. Ask them to share it with you.";
  }
  return null;
}

export interface TeamRelayOptions {
  url: string; // the shared Paseo, e.g. http://127.0.0.1:80
  credential: () => string | null; // the daemon's local credential, read fresh (it changes when Paseo restarts)
  index: ProjectIndex;
  viewer: Viewer;
  claim: (root: string) => void; // a project this person just created becomes theirs
  live: LiveRegistry;
  meta: { sessionId: number | null; tokenId: number | null; userId: number; spaceId: number };
  echoProtocol?: string;
}

const chosen = new WeakMap<IncomingMessage, string>();
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 * 1024, handleProtocols: (_o, req) => chosen.get(req) || false });
const MAX_QUEUE = 500;

export function relayTeamWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, o: TeamRelayOptions): void {
  const target = new URL(o.url);
  if (o.echoProtocol) chosen.set(req, o.echoProtocol);
  wss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket(`ws://${target.host}${req.url ?? "/ws"}`, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024, handshakeTimeout: 15_000 });
    const queue: { data: Buffer; isBinary: boolean }[] = [];
    const priming = new Set<string>();
    const pendingCreate = new Set<string>();
    let ready = false; // client requests are held until we know which projects already exist
    let primeSent = false;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let unregister = () => {};

    const finish = (code = 1011, reason = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      const safeCode = code === 1005 || code === 1006 || code < 1000 ? 1000 : code;
      try { client.close(safeCode, reason.slice(0, 100)); } catch { client.terminate(); }
      try { upstream.close(); } catch { upstream.terminate(); }
    };
    unregister = o.live.add({ ...o.meta, close: (reason) => finish(reason === "refresh" ? 1012 : 4403, reason) });

    const toClient = (data: unknown, isBinary = false) => { if (client.readyState === WebSocket.OPEN) client.send(isBinary ? (data as Buffer) : JSON.stringify(data), { binary: isBinary }); };
    const deny = (m: Obj, error: string) => toClient({ type: "session", message: { type: "rpc_error", payload: { requestId: str(m.requestId) ?? "", requestType: str(m.type), error, code: "not_shared" } } });

    const forward = (data: Buffer, isBinary: boolean) => {
      if (isBinary) return void upstream.send(data, { binary: true }); // terminal input frames
      let frame: Obj;
      try { frame = JSON.parse(data.toString("utf8")) as Obj; } catch { return; }
      if (frame.type === "session" && isObj(frame.message)) {
        const m = frame.message;
        // Phone push notifications are sent for every chat on the machine, so only the owner registers for them.
        if (m.type === "register_push_token" && !o.viewer.isOwner()) return;
        const error = checkInbound(m, o.index, o.viewer);
        if (error) return deny(m, error);
        if (CREATE_TYPES.has(str(m.type) ?? "") && !o.viewer.isOwner()) {
          const path = createPath(m);
          if (path && !o.index.hasRoot(path)) o.claim(path);
          if (str(m.requestId)) pendingCreate.add(m.requestId as string);
        }
        // Apps ask only for "changes since last time". Being given (or losing) a project is not a change to the daemon,
        // so always fetch a full snapshot, which replaces whatever the app had cached.
        if (isObj(m.sync) && Object.keys(m.sync).length) return void upstream.send(JSON.stringify({ ...frame, message: { ...m, sync: {} } }));
      }
      upstream.send(data.toString("utf8"));
    };
    const release = () => {
      if (ready) return;
      ready = true;
      clearTimeout(timer);
      for (const q of queue.splice(0)) forward(q.data, q.isBinary);
    };

    client.on("message", (raw, isBinary) => {
      let data = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
      if (!isBinary) {
        let frame: Obj | undefined;
        try { frame = JSON.parse(data.toString("utf8")) as Obj; } catch { return; }
        if (frame.type === "hello") {
          // authenticate to the shared Paseo as a local client; never forward what the browser sent as a credential
          const token = o.credential();
          if (!token) return finish(1013, "Paseo is not running");
          const caps = isObj(frame.capabilities) ? { ...frame.capabilities } : {};
          delete caps.binary_chunking_v1; // chunked frames would bypass filtering
          data = Buffer.from(JSON.stringify({ ...frame, capabilities: caps, auth: { kind: "localCredential", token } }));
          if (upstream.readyState === WebSocket.OPEN) upstream.send(data.toString("utf8"));
          else upstream.once("open", () => upstream.send(data.toString("utf8")));
          return;
        }
        if (frame.type !== "session" && upstream.readyState === WebSocket.OPEN) return void upstream.send(data.toString("utf8")); // pings
      }
      if (ready) forward(data, isBinary);
      else if (queue.length < MAX_QUEUE) queue.push({ data, isBinary });
      else finish(1008, "too many queued messages");
    });

    upstream.on("message", (raw, isBinary) => {
      const data = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
      if (isBinary) return toClient(data, true);
      let frame: Obj;
      try { frame = JSON.parse(data.toString("utf8")) as Obj; } catch { return; }
      if (!primeSent && frame.type !== "hello.rejected") {
        // first answer from the daemon = admitted. Ask for the existing projects/workspaces before relaying requests.
        primeSent = true;
        for (const type of ["project.list.request", "fetch_workspaces_request"]) {
          const requestId = `pt-prime-${randomBytes(6).toString("hex")}`;
          priming.add(requestId);
          upstream.send(JSON.stringify({ type: "session", message: { type, requestId } }));
        }
        timer = setTimeout(release, 5000);
      }
      if (frame.type !== "session" || !isObj(frame.message)) return toClient(frame);
      const message = frame.message;
      const payload = isObj(message.payload) ? message.payload : message;
      const requestId = str(payload.requestId);
      if (requestId && priming.has(requestId)) {
        priming.delete(requestId);
        filterOutbound(message, o.index, o.viewer); // learn only
        if (!priming.size) release();
        return;
      }
      const filtered = filterOutbound(message, o.index, o.viewer, (root) => {
        if (pendingCreate.size && !o.viewer.isOwner()) o.claim(root);
      });
      if (requestId && !str(message.type)?.endsWith("update")) pendingCreate.delete(requestId);
      if (filtered) toClient({ ...frame, message: filtered });
    });

    client.on("close", (code, reason) => finish(code, reason.toString()));
    client.on("error", () => finish(1011, "client error"));
    upstream.on("close", (code, reason) => finish(code, reason.toString()));
    upstream.on("error", (e) => { console.error(`[gateway] shared Paseo unreachable: ${e.message}`); finish(1013, "Paseo is not reachable"); });
  });
}
