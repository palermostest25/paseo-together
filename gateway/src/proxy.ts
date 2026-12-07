import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { Backend } from "./backends.ts";

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade"]);
// Client-supplied headers that must never reach a backend (identity, credentials, proxy hints).
const STRIP_REQUEST = new Set(["cookie", "authorization", "host", "origin", "referer", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "forwarded", "x-real-ip", "cf-connecting-ip", "x-paseo-principal", "content-length"]);

// Daemon routes that are not meant to be reachable by browsers through the gateway. Express routes are case-insensitive and
// tolerate encoded characters, so match on a normalized form of the RAW request target, not the parsed URL.
const BLOCKED_PATHS = [/^\/mcp(\/|$)/];

/**
 * A request target must be plain origin-form ("/path?query"): no absolute-form, no protocol-relative "//host", no backslashes,
 * no encoded slashes/backslashes/dots and no dot-segments. Paseo's API never needs any of these, and refusing them removes
 * every normalization ambiguity between this gateway and the daemon's router.
 */
export function isSafeRequestTarget(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== "string" || !/^\/(?!\/)[^\\\0]*$/.test(rawUrl)) return false;
  const path = rawUrl.split("?")[0] ?? "";
  if (/%(2f|5c|2e|00)/i.test(path)) return false;
  return !path.split("/").some((seg) => seg === "." || seg === "..");
}

export function isBlockedBackendPath(rawUrl: string): boolean {
  let path = rawUrl.split("?")[0] ?? "";
  try {
    path = decodeURIComponent(path);
  } catch {
    return true; // undecodable paths are never legitimate
  }
  path = path.toLowerCase().replace(/\/{2,}/g, "/");
  return BLOCKED_PATHS.some((re) => re.test(path));
}

const DOCK_TAG = '<script src="/_pt/dock.js" defer></script>';

/** Insert the portal dock link into an HTML document (before </body>, else appended). */
export function injectDock(html: string): string {
  return html.includes("</body>") ? html.replace("</body>", () => `${DOCK_TAG}</body>`) : html + DOCK_TAG;
}

export interface ConnectionHint {
  listen: string; // host:port the browser must connect to (the gateway's public address, never the loopback backend)
  useTls: boolean;
}

/** The address the browser used to reach the gateway. TLS is assumed only for the configured public https hostname. */
export function hintFor(publicUrl: string, hostHeader: string): ConnectionHint {
  const pub = new URL(publicUrl);
  const host = hostHeader.toLowerCase();
  const hostname = host.replace(/:\d+$/, "");
  const useTls = pub.protocol === "https:" && hostname === pub.hostname.toLowerCase();
  return { listen: /:\d+$/.test(host) ? host : `${host}:${useTls ? 443 : 80}`, useTls };
}

const HINT_RE = /<script>window\.__PASEO_INITIAL_DAEMON_CONNECTION__=[^<]*<\/script>/;

/**
 * The daemon builds the web UI's "connect to this host" hint from the Host header it sees, which behind the gateway is
 * the private loopback backend. Replace it with the address the browser actually used so the stock UI connects to the
 * gateway (and is authenticated by the sign-in cookie) with no manual host setup.
 */
export function rewriteConnectionHint(html: string, hint: ConnectionHint): string {
  const json = JSON.stringify({ listen: hint.listen, useTls: hint.useTls, label: "Paseo Together" }).replace(/</g, "\\u003C").replace(/>/g, "\\u003E").replace(/&/g, "\\u0026");
  const tag = `<script>window.__PASEO_INITIAL_DAEMON_CONNECTION__=${json}</script>`;
  if (HINT_RE.test(html)) return html.replace(HINT_RE, () => tag);
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, () => `${tag}</head>`) : tag + html;
}

export function proxyHttp(req: IncomingMessage, res: ServerResponse, backend: Pick<Backend, "url">, secret: string | null, opts: { dock?: boolean; hint?: ConnectionHint } = {}): void {
  const target = new URL(backend.url);
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (HOP.has(lk) || STRIP_REQUEST.has(lk) || v === undefined) continue;
    headers[lk] = v;
  }
  headers.host = target.host;
  if (secret) headers.authorization = `Bearer ${secret}`;
  if (opts.dock) headers["accept-encoding"] = "identity"; // we may rewrite the HTML, so do not accept compressed bodies
  if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
  const up = http.request(
    { host: target.hostname, port: target.port, path: req.url, method: req.method, headers, timeout: 120_000 },
    (ur) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(ur.headers)) {
        const lk = k.toLowerCase();
        if (HOP.has(lk) || lk === "set-cookie" || v === undefined) continue;
        out[lk] = v;
      }
      if (opts.dock && ur.statusCode === 200 && String(ur.headers["content-type"] ?? "").startsWith("text/html")) {
        const chunks: Buffer[] = [];
        let size = 0;
        ur.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 4_000_000) ur.destroy(); // not a normal app shell; give up rather than buffer unbounded
          else chunks.push(c);
        });
        ur.on("end", () => {
          let body = injectDock(Buffer.concat(chunks).toString("utf8"));
          if (opts.hint) body = rewriteConnectionHint(body, opts.hint);
          delete out.etag;
          out["content-length"] = Buffer.byteLength(body);
          res.writeHead(200, out);
          res.end(body);
        });
        ur.on("error", () => res.destroy());
        return;
      }
      res.writeHead(ur.statusCode ?? 502, out);
      ur.pipe(res);
    },
  );
  up.on("timeout", () => up.destroy(new Error("upstream timeout")));
  up.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Your Paseo environment is not reachable right now." }));
    } else res.destroy();
  });
  res.on("close", () => up.destroy());
  req.pipe(up);
}

export interface LiveConn {
  sessionId: number | null; // cookie-session connections
  tokenId: number | null; // app-password connections
  userId: number;
  spaceId: number;
  close: (reason: string) => void;
}

export class LiveRegistry {
  private readonly conns = new Set<LiveConn>();
  add(c: LiveConn): () => void {
    this.conns.add(c);
    return () => this.conns.delete(c);
  }
  closeWhere(pred: (c: LiveConn) => boolean, reason: string): number {
    let n = 0;
    for (const c of [...this.conns]) {
      if (pred(c)) {
        c.close(reason);
        this.conns.delete(c);
        n += 1;
      }
    }
    return n;
  }
  all(): LiveConn[] {
    return [...this.conns];
  }
  size(): number {
    return this.conns.size;
  }
}

const chosenProtocol = new WeakMap<IncomingMessage, string>();
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 256 * 1024 * 1024,
  // Echo exactly the subprotocol the daemon selected (never a client-chosen bearer protocol).
  handleProtocols: (_offered, req) => chosenProtocol.get(req) || false,
});

/**
 * Bridge a browser WebSocket to a backend daemon. The caller has already authenticated the cookie session,
 * validated Origin and authorized `space.use`. Upstream is authenticated with the injected backend secret
 * via the Authorization header (admission is then established by the daemon without any in-band password).
 */
export function proxyWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  backend: Backend,
  secret: string,
  live: LiveRegistry,
  meta: { sessionId: number | null; tokenId: number | null; userId: number; spaceId: number },
  echoProtocol?: string,
): void {
  const target = new URL(backend.url);
  const offered = String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((p) => p && !p.startsWith("paseo.bearer."));
  const upstream = new WebSocket(`ws://${target.host}${req.url ?? "/"}`, offered, {
    headers: { authorization: `Bearer ${secret}` },
    perMessageDeflate: false,
    maxPayload: 256 * 1024 * 1024,
    handshakeTimeout: 15_000,
  });
  const queued: { data: Buffer; isBinary: boolean }[] = [];
  let downstream: WebSocket | null = null;
  let upstreamOpen = false;
  let done = false;
  let unregister = () => {};

  const finish = (code = 1011, reason = "") => {
    if (done) return;
    done = true;
    unregister();
    const safe = reason.slice(0, 100);
    try {
      downstream?.close(code === 1005 || code === 1006 ? 1000 : code, safe);
    } catch {
      downstream?.terminate();
    }
    try {
      upstream.close();
    } catch {
      upstream.terminate();
    }
  };

  upstream.once("unexpected-response", (_r, resp) => {
    console.error(`[gateway] upstream WS refused: HTTP ${resp.statusCode} (space ${meta.spaceId})`);
    resp.resume();
    if (!downstream) {
      const starting = resp.statusCode === 503;
      socket.write(`HTTP/1.1 ${starting ? "503 Service Unavailable" : "502 Bad Gateway"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    }
    finish();
  });
  upstream.once("error", (e) => {
    console.error(`[gateway] upstream WS error: ${e.message.replace(/Bearer\s+\S+/g, "Bearer ***")} (space ${meta.spaceId})`);
    if (!downstream) {
      socket.write(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    }
    finish(1011, "upstream error");
  });
  upstream.once("open", () => {
    upstreamOpen = true;
    // Clients that authenticated with a `paseo.bearer.*` subprotocol require it to be echoed (as the real daemon does).
    const echo = echoProtocol ?? upstream.protocol;
    if (echo) chosenProtocol.set(req, echo);
    wss.handleUpgrade(req, socket, head, (ws) => {
      downstream = ws;
      unregister = live.add({
        ...meta,
        close: (reason) => {
          finish(4403, reason);
          ws.terminate();
        },
      });
      for (const m of queued) upstream.send(m.data, { binary: m.isBinary });
      queued.length = 0;
      ws.on("message", (data, isBinary) => {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (upstreamOpen && upstream.readyState === WebSocket.OPEN) upstream.send(buf, { binary: isBinary });
        else queued.push({ data: buf, isBinary });
      });
      ws.on("close", (code, reason) => finish(code, reason.toString()));
      ws.on("error", () => finish(1011, "client error"));
    });
  });
  upstream.on("message", (data, isBinary) => {
    if (downstream && downstream.readyState === WebSocket.OPEN) {
      downstream.send(Array.isArray(data) ? Buffer.concat(data) : (data as Buffer), { binary: isBinary });
    }
  });
  upstream.on("close", (code, reason) => finish(code, reason.toString()));
}

/**
 * Behave like a password-protected Paseo daemon for a client that presented no (or a wrong) credential: complete the
 * WebSocket handshake, wait for the client's hello, answer `hello.rejected` (so Paseo apps show their password prompt)
 * and close with the daemon's auth-failure code 4401. Nothing is forwarded anywhere.
 */
export function rejectWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, reason: "password_required" | "incorrect_password", echoProtocol?: string): void {
  if (echoProtocol) chosenProtocol.set(req, echoProtocol);
  wss.handleUpgrade(req, socket, head, (ws) => {
    const text = reason === "password_required" ? "Password required" : "Incorrect password";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(4401, text); } catch { ws.terminate(); }
    };
    const timer = setTimeout(finish, 15_000);
    ws.once("message", (data) => {
      try {
        const hello = JSON.parse(data.toString()) as { auth?: unknown; capabilities?: Record<string, unknown> };
        if (hello.auth || hello.capabilities?.["hello_rejection"] === true) { // same condition as the daemon (websocket-server.js rejectHello)
          ws.send(JSON.stringify({ type: "hello.rejected", reason, accepts: ["password"] }), finish);
          return;
        }
      } catch { /* not JSON: just close */ }
      finish();
    });
    ws.on("error", () => {});
  });
}
