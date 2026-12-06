import { hashSync } from "bcryptjs";

export const DAEMON_BCRYPT_COST = 12; // matches Paseo's DAEMON_PASSWORD_BCRYPT_COST

/** The daemon config a Together backend always runs with. Security-relevant keys are forced, never merged from disk. */
export function buildDaemonConfig(port: number, secret: string, existing: Record<string, unknown> = {}): Record<string, unknown> {
  const daemonExisting = (existing.daemon ?? {}) as Record<string, unknown>;
  return {
    ...existing,
    version: 1,
    daemon: {
      ...daemonExisting,
      listen: `127.0.0.1:${port}`, // loopback only; reachable remotely solely through the gateway
      hostnames: ["127.0.0.1", "localhost"],
      cors: { allowedOrigins: [] },
      relay: { enabled: false }, // no relay => no pairing/QR path that bypasses the gateway
      auth: { password: hashSync(secret, DAEMON_BCRYPT_COST) },
    },
    features: { ...((existing.features ?? {}) as Record<string, unknown>), webUi: { enabled: true } },
  };
}
