import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/**
 * Secret store for team credentials: one 0600 file per credential in a 0700 directory owned by the gateway user.
 * Same trust level as the gateway database. Secrets are never returned by any API, never logged, never put in the DB or audit log.
 */
export class CredentialVault {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  private file(id: number): string {
    if (!Number.isInteger(id) || id < 1) throw new Error("bad credential id");
    return join(this.dir, `${id}.secret`);
  }
  write(id: number, secret: string): void {
    const f = this.file(id);
    const tmp = `${f}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, secret, { mode: 0o600 });
    renameSync(tmp, f);
    chmodSync(f, 0o600);
  }
  read(id: number): string | null {
    const f = this.file(id);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  }
  remove(id: number): void {
    rmSync(this.file(id), { force: true });
  }
}
