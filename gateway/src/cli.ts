// Host-local administration. Runs as the gateway service user and talks to the DB directly:
//   ptctl create-admin <username>      (prompts for password; first-run bootstrap, no default credentials)
//   ptctl reset-password <username>
//   ptctl list-users
//   ptctl set-role <username> admin|member     (rescue: regain an administrator)
//   ptctl enable <username>
//   ptctl add-login <claude|api-key|openai-key> <name> <secret-file|->   (share a login with everyone; '-' reads stdin; delete the file afterwards)
//   ptctl backup <dest.db>
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { openDb } from "./db.ts";
import { Store, USERNAME_RE } from "./store.ts";
import { hashPassword, validatePasswordPolicy } from "./crypto.ts";
import { configFromEnv } from "./server.ts";
import { ProvisionQueue } from "./backends.ts";
import { CredentialVault } from "./vault.ts";
import { hintOf, validateSecret } from "./credentials.ts";
import { backup } from "node:sqlite";
import { chmodSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function prompt(question: string, hidden: boolean): Promise<string> {
  const muted = new Writable({ write: (_c, _e, cb) => cb() });
  const rl = createInterface({ input: process.stdin, output: hidden ? muted : process.stdout, terminal: hidden && process.stdin.isTTY });
  process.stdout.write(question);
  return new Promise((resolve) => rl.question("", (a) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(a); }));
}

async function readPassword(): Promise<string> {
  const p1 = await prompt("Password (12+ characters): ", true);
  const bad = validatePasswordPolicy(p1);
  if (bad) throw new Error(bad);
  if (process.stdin.isTTY) {
    const p2 = await prompt("Repeat password: ", true);
    if (p1 !== p2) throw new Error("Passwords do not match.");
  }
  return p1;
}

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  const cfg = configFromEnv();
  if (cmd === "backup") {
    if (!arg) throw new Error("usage: ptctl backup <dest.db>");
    const src = new DatabaseSync(cfg.dbPath);
    await backup(src, arg);
    chmodSync(arg, 0o600); // contains password hashes + session hashes
    console.log(`Backed up to ${arg}`);
    return;
  }
  const store = new Store(openDb(cfg.dbPath));
  if (cmd === "create-admin") {
    const username = (arg ?? "").toLowerCase();
    if (!USERNAME_RE.test(username)) throw new Error("usage: ptctl create-admin <username>  (3-24 chars: a-z, 0-9, - _)");
    if (store.getUserByName(username)) throw new Error("User already exists.");
    const ref = `u-${randomBytes(5).toString("hex")}`;
    const { user } = store.createUser({ username, displayName: username, passwordHash: await hashPassword(await readPassword()), role: "admin", mustChangePassword: false, backendRef: ref });
    new ProvisionQueue(cfg.queueDir).request(ref, "personal", username);
    store.audit(null, "user.created.cli", user.username, null, { role: "admin" });
    console.log(`Administrator '${username}' created. Open ${cfg.publicUrl}/_pt/ and sign in.`);
  } else if (cmd === "reset-password") {
    const user = store.getUserByName((arg ?? "").toLowerCase());
    if (!user) throw new Error("No such user.");
    store.setPassword(user.id, await hashPassword(await readPassword()), false);
    store.revokeUserSessions(user.id);
    store.audit(null, "password.reset.cli", user.username, null);
    console.log("Password reset; all sessions revoked. (Live streams close within seconds.)");
  } else if (cmd === "set-role") {
    const user = store.getUserByName((arg ?? "").toLowerCase());
    const role = process.argv[4];
    if (!user || (role !== "admin" && role !== "member")) throw new Error("usage: ptctl set-role <username> admin|member");
    if (role === "member" && user.role === "admin" && !user.disabled && store.adminCount() <= 1) throw new Error("There must always be at least one active administrator.");
    store.setRole(user.id, role);
    store.audit(null, role === "admin" ? "user.promoted.cli" : "user.demoted.cli", user.username, null);
    console.log(`${user.username} is now ${role === "admin" ? "an administrator" : "a member"}.`);
  } else if (cmd === "enable") {
    const user = store.getUserByName((arg ?? "").toLowerCase());
    if (!user) throw new Error("No such user.");
    store.setDisabled(user.id, false);
    store.audit(null, "user.enable.cli", user.username, null);
    console.log(`${user.username} enabled.`);
  } else if (cmd === "add-login") {
    const kind = arg === "claude" ? "claude_token" : arg === "api-key" ? "anthropic_api_key" : arg === "openai-key" ? "openai_api_key" : null;
    const [name, file] = [process.argv[4], process.argv[5]];
    if (!kind || !name || !file) throw new Error("usage: ptctl add-login <claude|api-key|openai-key> <name> <secret-file>");
    const v = validateSecret(kind, readFileSync(file === "-" ? 0 : file, "utf8"));
    if ("error" in v) throw new Error(v.error);
    if (store.listCredentials().some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new Error("A shared login with that name already exists.");
    const row = store.createCredential({ name, kind, hint: hintOf(v.secret), everyone: true, userIds: [], createdBy: null });
    new CredentialVault(cfg.credentialsDir!).write(row.id, v.secret);
    store.audit(null, "credential.created.cli", name, null, { kind, everyone: true });
    console.log(`Shared login '${name}' added for everyone. Running environments pick it up within seconds.`);
  } else if (cmd === "list-users") {
    for (const u of store.listUsers()) console.log(`${u.username}\t${u.role}${u.disabled ? "\tdisabled" : ""}`);
  } else {
    console.error("commands: create-admin <user> | reset-password <user> | set-role <user> admin|member | enable <user> | add-login <claude|api-key|openai-key> <name> <file> | list-users | backup <dest>");
    process.exit(2);
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
