import net from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { BACKEND_REF_RE } from "./backends.ts";

/**
 * Control hub. Workers (running as their own Unix users) connect OUT to this gateway-owned socket and authenticate as a
 * specific backend by answering an HMAC challenge with that backend's daemon secret. The socket is world-connectable,
 * so identity comes solely from knowing the secret (which only that backend's user and the gateway can read).
 * No shared groups or ACLs are needed, so backend users never gain access to each other's files.
 */
export class WorkerHub {
  private readonly conns = new Map<string, net.Socket>();
  private readonly pending = new Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly server: net.Server;
  private readonly socketPath: string;
  private readonly secretFor: (ref: string) => string | null;
  private connectListener: ((ref: string) => void) | null = null;

  constructor(socketPath: string, secretFor: (ref: string) => string | null) {
    this.socketPath = socketPath;
    this.secretFor = secretFor;
    this.server = net.createServer((sock) => this.onConnection(sock));
    this.server.maxConnections = 256;
  }

  listen(): Promise<void> {
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o755 });
    rmSync(this.socketPath, { force: true });
    return new Promise((resolve) => this.server.listen(this.socketPath, () => { chmodSync(this.socketPath, 0o666); resolve(); }));
  }
  close(): void {
    for (const s of this.conns.values()) s.destroy();
    this.server.close();
    rmSync(this.socketPath, { force: true });
  }
  /** Called (after authentication) every time a worker connects, e.g. to push current credentials to it. */
  onConnect(fn: (ref: string) => void): void {
    this.connectListener = fn;
  }
  isConnected(ref: string): boolean {
    return this.conns.has(ref);
  }

  private onConnection(sock: net.Socket): void {
    const nonce = randomBytes(24).toString("hex");
    let buf = "";
    let ref: string | null = null;
    const drop = setTimeout(() => sock.destroy(), 10_000); // must authenticate quickly
    sock.on("error", () => {});
    sock.write(JSON.stringify({ t: "challenge", nonce }) + "\n");
    sock.on("data", (d) => {
      buf += d.toString();
      if (buf.length > 1 << 20) return sock.destroy();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line); } catch { return sock.destroy(); }
        if (ref === null) {
          const claimed = String(msg.ref ?? "");
          const secret = BACKEND_REF_RE.test(claimed) ? this.secretFor(claimed) : null;
          const proof = Buffer.from(String(msg.proof ?? ""), "hex");
          const want = secret ? createHmac("sha256", secret).update(nonce).digest() : null;
          if (!want || proof.length !== want.length || !timingSafeEqual(proof, want)) return sock.destroy();
          ref = claimed;
          clearTimeout(drop);
          this.conns.get(ref)?.destroy(); // newest connection wins
          this.conns.set(ref, sock);
          sock.write(JSON.stringify({ t: "ready" }) + "\n");
          try { this.connectListener?.(claimed); } catch { /* a listener bug must not drop the worker */ }
        } else if (typeof msg.id === "string") {
          const p = this.pending.get(`${ref}:${msg.id}`); // replies are scoped to the authenticated ref
          if (p) { clearTimeout(p.timer); this.pending.delete(`${ref}:${msg.id}`); p.resolve((msg.result ?? {}) as Record<string, unknown>); }
        }
      }
    });
    sock.on("close", () => { clearTimeout(drop); if (ref && this.conns.get(ref) === sock) this.conns.delete(ref); });
  }

  call(ref: string, payload: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    const sock = this.conns.get(ref);
    if (!sock) return Promise.reject(new Error("worker not connected"));
    const id = randomBytes(8).toString("hex");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(`${ref}:${id}`); reject(new Error("worker timeout")); }, timeoutMs);
      this.pending.set(`${ref}:${id}`, { resolve, reject, timer });
      sock.write(JSON.stringify({ id, ...payload }) + "\n");
    });
  }
}
