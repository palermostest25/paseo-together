import type { DB } from "./db.ts";
import { hashToken, newToken } from "./crypto.ts";
import type { SpaceRole, UserRole } from "./policy.ts";

export interface UserRow {
  id: number;
  username: string;
  displayName: string;
  passwordHash: string;
  role: UserRole;
  disabled: boolean;
  mustChangePassword: boolean;
}
export interface SpaceRow {
  id: number;
  name: string;
  kind: "personal" | "shared";
  ownerUserId: number;
  backendRef: string;
  archived: boolean;
}
export type CredentialKind = "claude_token" | "anthropic_api_key" | "openai_api_key";
export interface CredentialRow {
  id: number;
  name: string;
  kind: CredentialKind;
  hint: string;
  everyone: boolean;
  userIds: number[];
  createdAt: number;
  updatedAt: number;
}
export interface SessionRow {
  id: number;
  userId: number;
  csrfToken: string;
  activeSpaceId: number | null;
  expiresAt: number;
  lastSeenAt: number;
  createdAt: number;
}

export const USERNAME_RE = /^[a-z][a-z0-9_-]{2,23}$/;
export const SESSION_ABSOLUTE_MS = 30 * 24 * 3600 * 1000;
export const SESSION_IDLE_MS = 7 * 24 * 3600 * 1000;

type Row = Record<string, unknown>;
const userFrom = (r: Row): UserRow => ({
  id: r.id as number,
  username: r.username as string,
  displayName: r.display_name as string,
  passwordHash: r.password_hash as string,
  role: r.role as UserRole,
  disabled: r.disabled === 1,
  mustChangePassword: r.must_change_password === 1,
});
const spaceFrom = (r: Row): SpaceRow => ({
  id: r.id as number,
  name: r.name as string,
  kind: r.kind as "personal" | "shared",
  ownerUserId: r.owner_user_id as number,
  backendRef: r.backend_ref as string,
  archived: r.archived === 1,
});

export class Store {
  readonly db: DB;
  readonly now: () => number;
  constructor(db: DB, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = fn();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- audit (never record tokens, passwords or conversation content) ----
  audit(actor: number | null, action: string, target: string | null, ip: string | null, detail?: Record<string, string | number | boolean>): void {
    this.db
      .prepare("INSERT INTO audit_events (at, actor_user_id, action, target, ip, detail) VALUES (?,?,?,?,?,?)")
      .run(this.now(), actor, action, target, ip, detail ? JSON.stringify(detail) : null);
  }
  recentAudit(limit = 100): Row[] {
    return this.db
      .prepare("SELECT a.at AS at, u.username AS actor, a.action AS action, a.target AS target, a.ip AS ip, a.detail AS detail FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id ORDER BY a.id DESC LIMIT ?")
      .all(limit) as Row[];
  }

  // ---- users ----
  userCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c;
  }
  getUserByName(username: string): UserRow | null {
    const r = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as Row | undefined;
    return r ? userFrom(r) : null;
  }
  getUser(id: number): UserRow | null {
    const r = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Row | undefined;
    return r ? userFrom(r) : null;
  }
  listUsers(): UserRow[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY username").all() as Row[]).map(userFrom);
  }
  /** Creates the user AND their personal space atomically. */
  createUser(input: { username: string; displayName: string; passwordHash: string; role: UserRole; mustChangePassword: boolean; backendRef: string }): { user: UserRow; space: SpaceRow } {
    if (!USERNAME_RE.test(input.username)) throw new Error("invalid username");
    return this.tx(() => {
      const t = this.now();
      const res = this.db
        .prepare("INSERT INTO users (username, display_name, password_hash, role, must_change_password, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
        .run(input.username, input.displayName, input.passwordHash, input.role, input.mustChangePassword ? 1 : 0, t, t);
      const userId = Number(res.lastInsertRowid);
      const sp = this.db
        .prepare("INSERT INTO spaces (name, kind, owner_user_id, backend_ref, created_at) VALUES (?, 'personal', ?, ?, ?)")
        .run("My projects", userId, input.backendRef, t);
      const spaceId = Number(sp.lastInsertRowid);
      this.db.prepare("INSERT INTO space_members (space_id, user_id, role, created_at) VALUES (?,?,'owner',?)").run(spaceId, userId, t);
      return { user: this.getUser(userId)!, space: this.getSpace(spaceId)! };
    });
  }
  setPassword(userId: number, passwordHash: string, mustChange: boolean): void {
    this.db.prepare("UPDATE users SET password_hash = ?, must_change_password = ?, updated_at = ? WHERE id = ?").run(passwordHash, mustChange ? 1 : 0, this.now(), userId);
  }
  setDisabled(userId: number, disabled: boolean): void {
    this.db.prepare("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?").run(disabled ? 1 : 0, this.now(), userId);
  }
  setRole(userId: number, role: UserRole): void {
    this.db.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(role, this.now(), userId);
  }
  /** Per-user activity for the admin screen: last time any live session was used, and how many are open. */
  userActivity(): Map<number, { lastSeenAt: number | null; openSessions: number }> {
    const rows = this.db
      .prepare("SELECT u.id AS id, MAX(s.last_seen_at) AS last, SUM(CASE WHEN s.revoked_at IS NULL AND s.expires_at > ? THEN 1 ELSE 0 END) AS open FROM users u LEFT JOIN sessions s ON s.user_id = u.id GROUP BY u.id")
      .all(this.now()) as Row[];
    return new Map(rows.map((r) => [r.id as number, { lastSeenAt: (r.last as number | null) ?? null, openSessions: Number(r.open ?? 0) }]));
  }
  adminCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND disabled=0").get() as { c: number }).c;
  }

  // ---- team mode: project sharing ----
  projectMembers(root: string): number[] {
    return (this.db.prepare("SELECT user_id FROM project_access WHERE root = ? ORDER BY user_id").all(root) as { user_id: number }[]).map((r) => r.user_id);
  }
  setProjectMembers(root: string, userIds: number[]): void {
    this.db.prepare("DELETE FROM project_access WHERE root = ?").run(root);
    for (const u of new Set(userIds)) if (this.getUser(u)) this.db.prepare("INSERT INTO project_access (root, user_id) VALUES (?,?)").run(root, u);
  }
  /** The person unshared projects belong to: the longest-standing active administrator. */
  ownerUserId(): number {
    const r = this.db.prepare("SELECT id FROM users WHERE role = 'admin' AND disabled = 0 ORDER BY id LIMIT 1").get() as { id: number } | undefined;
    return r?.id ?? 0;
  }

  // ---- team credentials (metadata only; secrets live in the vault) ----
  private credentialFrom(r: Row): CredentialRow {
    const users = (this.db.prepare("SELECT user_id FROM credential_grants WHERE credential_id = ? ORDER BY user_id").all(r.id as number) as { user_id: number }[]).map((x) => x.user_id);
    return { id: r.id as number, name: r.name as string, kind: r.kind as CredentialKind, hint: r.hint as string, everyone: r.everyone === 1, userIds: users, createdAt: r.created_at as number, updatedAt: r.updated_at as number };
  }
  listCredentials(): CredentialRow[] {
    return (this.db.prepare("SELECT * FROM credentials ORDER BY id").all() as Row[]).map((r) => this.credentialFrom(r));
  }
  getCredential(id: number): CredentialRow | null {
    const r = this.db.prepare("SELECT * FROM credentials WHERE id = ?").get(id) as Row | undefined;
    return r ? this.credentialFrom(r) : null;
  }
  createCredential(input: { name: string; kind: CredentialKind; hint: string; everyone: boolean; userIds: number[]; createdBy: number | null }): CredentialRow {
    return this.tx(() => {
      const t = this.now();
      const res = this.db.prepare("INSERT INTO credentials (name, kind, hint, everyone, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run(input.name, input.kind, input.hint, input.everyone ? 1 : 0, input.createdBy, t, t);
      const id = Number(res.lastInsertRowid);
      this.setCredentialGrants(id, input.userIds);
      return this.getCredential(id)!;
    });
  }
  updateCredential(id: number, patch: { name?: string; hint?: string; everyone?: boolean; userIds?: number[] }): void {
    this.tx(() => {
      const t = this.now();
      if (patch.name !== undefined) this.db.prepare("UPDATE credentials SET name = ?, updated_at = ? WHERE id = ?").run(patch.name, t, id);
      if (patch.hint !== undefined) this.db.prepare("UPDATE credentials SET hint = ?, updated_at = ? WHERE id = ?").run(patch.hint, t, id);
      if (patch.everyone !== undefined) this.db.prepare("UPDATE credentials SET everyone = ?, updated_at = ? WHERE id = ?").run(patch.everyone ? 1 : 0, t, id);
      if (patch.userIds !== undefined) this.setCredentialGrants(id, patch.userIds);
    });
  }
  private setCredentialGrants(id: number, userIds: number[]): void {
    this.db.prepare("DELETE FROM credential_grants WHERE credential_id = ?").run(id);
    for (const u of new Set(userIds)) if (this.getUser(u)) this.db.prepare("INSERT INTO credential_grants (credential_id, user_id) VALUES (?,?)").run(id, u);
  }
  deleteCredential(id: number): void {
    this.db.prepare("DELETE FROM credentials WHERE id = ?").run(id);
  }
  /** Credentials a person may use: everything marked for everyone plus anything granted to them. Oldest first. */
  credentialsForUser(userId: number): CredentialRow[] {
    const rows = this.db.prepare("SELECT c.* FROM credentials c WHERE c.everyone = 1 OR EXISTS (SELECT 1 FROM credential_grants g WHERE g.credential_id = c.id AND g.user_id = ?) ORDER BY c.id").all(userId) as Row[];
    return rows.map((r) => this.credentialFrom(r));
  }
  /** Every live space and who owns it (a space receives its OWNER's credentials). */
  listLiveSpaces(): { id: number; ownerUserId: number; backendRef: string }[] {
    return (this.db.prepare("SELECT id, owner_user_id, backend_ref FROM spaces WHERE archived = 0").all() as Row[]).map((r) => ({ id: r.id as number, ownerUserId: r.owner_user_id as number, backendRef: r.backend_ref as string }));
  }

  // ---- sessions ----
  createSession(userId: number, userAgent: string | null): { token: string; row: SessionRow } {
    const token = newToken(32);
    const t = this.now();
    const personal = this.personalSpaceOf(userId);
    const res = this.db
      .prepare("INSERT INTO sessions (user_id, token_hash, csrf_token, active_space_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?,?,?,?,?,?,?,?)")
      .run(userId, hashToken(token), newToken(24), personal?.id ?? null, t, t, t + SESSION_ABSOLUTE_MS, userAgent?.slice(0, 200) ?? null);
    return { token, row: this.getSessionById(Number(res.lastInsertRowid))! };
  }
  private getSessionById(id: number): SessionRow | null {
    const r = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return r ? sessionFrom(r) : null;
  }
  /** Resolve a cookie token to a live session + user. Enforces expiry, idle timeout, revocation, disabled users. */
  resolveSession(token: string): { session: SessionRow; user: UserRow } | null {
    const r = this.db.prepare("SELECT * FROM sessions WHERE token_hash = ? AND revoked_at IS NULL").get(hashToken(token)) as Row | undefined;
    if (!r) return null;
    const session = sessionFrom(r);
    const t = this.now();
    if (t >= session.expiresAt || t - session.lastSeenAt >= SESSION_IDLE_MS) {
      this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(t, session.id);
      return null;
    }
    const user = this.getUser(session.userId);
    if (!user || user.disabled) return null;
    if (t - session.lastSeenAt > 60_000) this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").run(t, session.id);
    return { session, user };
  }
  /** Used by the live-stream sweeper: is this session still valid right now? */
  isSessionLive(sessionId: number): { userId: number } | null {
    const r = this.db.prepare("SELECT user_id, expires_at, last_seen_at, revoked_at FROM sessions WHERE id = ?").get(sessionId) as Row | undefined;
    if (!r || r.revoked_at !== null) return null;
    const t = this.now();
    if (t >= (r.expires_at as number)) return null;
    const user = this.getUser(r.user_id as number);
    if (!user || user.disabled) return null;
    return { userId: user.id };
  }
  revokeSessionByToken(token: string): number | null {
    const r = this.db.prepare("SELECT id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL").get(hashToken(token)) as { id: number } | undefined;
    if (!r) return null;
    this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(this.now(), r.id);
    return r.id;
  }
  /** Revoke all of a user's sessions (optionally keeping one). Returns revoked session ids. */
  revokeUserSessions(userId: number, exceptSessionId?: number): number[] {
    const rows = this.db.prepare("SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT ?").all(userId, exceptSessionId ?? null) as { id: number }[];
    this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT ?").run(this.now(), userId, exceptSessionId ?? null);
    return rows.map((r) => r.id);
  }
  listSessions(userId: number): { id: number; createdAt: number; lastSeenAt: number; userAgent: string | null }[] {
    return (this.db.prepare("SELECT id, created_at, last_seen_at, user_agent FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id DESC").all(userId, this.now()) as Row[]).map((r) => ({
      id: r.id as number,
      createdAt: r.created_at as number,
      lastSeenAt: r.last_seen_at as number,
      userAgent: (r.user_agent as string | null) ?? null,
    }));
  }
  setActiveSpace(sessionId: number, spaceId: number | null): void {
    this.db.prepare("UPDATE sessions SET active_space_id = ? WHERE id = ?").run(spaceId, sessionId);
  }
  /** Sessions whose active space is `spaceId` and whose user is `userId` (used to cut live streams on unshare). */
  sessionsOnSpace(spaceId: number, userId?: number): number[] {
    const rows = (userId === undefined
      ? this.db.prepare("SELECT id FROM sessions WHERE active_space_id = ? AND revoked_at IS NULL").all(spaceId)
      : this.db.prepare("SELECT id FROM sessions WHERE active_space_id = ? AND user_id = ? AND revoked_at IS NULL").all(spaceId, userId)) as { id: number }[];
    return rows.map((r) => r.id);
  }

  // ---- app passwords (native apps / app.paseo.sh) ----
  createAppToken(userId: number, spaceId: number, label: string): { token: string; id: number } {
    const token = "pt_" + newToken(32); // 'pt_' + base64url: valid as a Paseo client password / bearer
    const res = this.db.prepare("INSERT INTO app_tokens (user_id, space_id, label, token_hash, created_at) VALUES (?,?,?,?,?)").run(userId, spaceId, label, hashToken(token), this.now());
    return { token, id: Number(res.lastInsertRowid) };
  }
  resolveAppToken(token: string): { id: number; userId: number; spaceId: number } | null {
    const r = this.db.prepare("SELECT id, user_id, space_id, last_used_at FROM app_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(hashToken(token)) as Row | undefined;
    if (!r) return null;
    const t = this.now();
    if (r.last_used_at === null || t - (r.last_used_at as number) > 60_000) this.db.prepare("UPDATE app_tokens SET last_used_at = ? WHERE id = ?").run(t, r.id as number);
    return { id: r.id as number, userId: r.user_id as number, spaceId: r.space_id as number };
  }
  isTokenLive(tokenId: number): { userId: number } | null {
    const r = this.db.prepare("SELECT user_id FROM app_tokens WHERE id = ? AND revoked_at IS NULL").get(tokenId) as { user_id: number } | undefined;
    const user = r ? this.getUser(r.user_id) : null;
    return user && !user.disabled ? { userId: user.id } : null;
  }
  listAppTokens(userId: number): { id: number; label: string; spaceId: number; spaceName: string; createdAt: number; lastUsedAt: number | null }[] {
    return (this.db.prepare("SELECT t.id, t.label, t.space_id, s.name AS space_name, t.created_at, t.last_used_at FROM app_tokens t JOIN spaces s ON s.id = t.space_id WHERE t.user_id = ? AND t.revoked_at IS NULL ORDER BY t.id DESC").all(userId) as Row[]).map((r) => ({
      id: r.id as number, label: r.label as string, spaceId: r.space_id as number, spaceName: r.space_name as string, createdAt: r.created_at as number, lastUsedAt: (r.last_used_at as number | null) ?? null,
    }));
  }
  countAppTokens(userId: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM app_tokens WHERE user_id = ? AND revoked_at IS NULL").get(userId) as { c: number }).c;
  }
  /** Revoke one token owned by `userId`. Returns whether it existed. */
  revokeAppToken(userId: number, tokenId: number): boolean {
    return this.db.prepare("UPDATE app_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(this.now(), tokenId, userId).changes > 0;
  }
  revokeUserAppTokens(userId: number): void {
    this.db.prepare("UPDATE app_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(this.now(), userId);
  }
  revokeAppTokensForSpace(userId: number, spaceId: number): void {
    this.db.prepare("UPDATE app_tokens SET revoked_at = ? WHERE user_id = ? AND space_id = ? AND revoked_at IS NULL").run(this.now(), userId, spaceId);
  }

  // ---- spaces & membership ----
  getSpace(id: number): SpaceRow | null {
    const r = this.db.prepare("SELECT * FROM spaces WHERE id = ?").get(id) as Row | undefined;
    return r ? spaceFrom(r) : null;
  }
  personalSpaceOf(userId: number): SpaceRow | null {
    const r = this.db.prepare("SELECT * FROM spaces WHERE owner_user_id = ? AND kind = 'personal'").get(userId) as Row | undefined;
    return r ? spaceFrom(r) : null;
  }
  membershipRole(spaceId: number, userId: number): SpaceRole | null {
    const r = this.db.prepare("SELECT role FROM space_members WHERE space_id = ? AND user_id = ?").get(spaceId, userId) as { role: SpaceRole } | undefined;
    return r?.role ?? null;
  }
  /** Only spaces the user is a member of. Admin status does NOT widen this list. */
  listSpacesFor(userId: number): { space: SpaceRow; role: SpaceRole }[] {
    const rows = this.db
      .prepare("SELECT s.*, m.role AS member_role FROM spaces s JOIN space_members m ON m.space_id = s.id WHERE m.user_id = ? AND s.archived = 0 ORDER BY s.kind, s.name")
      .all(userId) as Row[];
    return rows.map((r) => ({ space: spaceFrom(r), role: r.member_role as SpaceRole }));
  }
  createSharedSpace(name: string, ownerUserId: number, backendRef: string): SpaceRow {
    return this.tx(() => {
      const t = this.now();
      const res = this.db.prepare("INSERT INTO spaces (name, kind, owner_user_id, backend_ref, created_at) VALUES (?, 'shared', ?, ?, ?)").run(name, ownerUserId, backendRef, t);
      const id = Number(res.lastInsertRowid);
      this.db.prepare("INSERT INTO space_members (space_id, user_id, role, created_at) VALUES (?,?,'owner',?)").run(id, ownerUserId, t);
      return this.getSpace(id)!;
    });
  }
  renameSpace(id: number, name: string): void {
    this.db.prepare("UPDATE spaces SET name = ? WHERE id = ?").run(name, id);
  }
  setArchived(id: number, archived: boolean): void {
    this.db.prepare("UPDATE spaces SET archived = ? WHERE id = ?").run(archived ? 1 : 0, id);
  }
  listMembers(spaceId: number): { userId: number; username: string; displayName: string; role: SpaceRole }[] {
    return (this.db.prepare("SELECT u.id, u.username, u.display_name, m.role FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ? ORDER BY m.role DESC, u.username").all(spaceId) as Row[]).map((r) => ({
      userId: r.id as number,
      username: r.username as string,
      displayName: r.display_name as string,
      role: r.role as SpaceRole,
    }));
  }
  addMember(spaceId: number, userId: number, role: SpaceRole, addedBy: number): void {
    this.db
      .prepare("INSERT INTO space_members (space_id, user_id, role, added_by, created_at) VALUES (?,?,?,?,?) ON CONFLICT(space_id, user_id) DO UPDATE SET role = excluded.role")
      .run(spaceId, userId, role, addedBy, this.now());
  }
  /** Removes a member. Refuses to remove the last owner. Returns whether a row was removed. */
  removeMember(spaceId: number, userId: number): boolean {
    return this.tx(() => {
      const role = this.membershipRole(spaceId, userId);
      if (!role) return false;
      if (role === "owner") {
        const owners = (this.db.prepare("SELECT COUNT(*) AS c FROM space_members WHERE space_id = ? AND role = 'owner'").get(spaceId) as { c: number }).c;
        if (owners <= 1) throw new Error("cannot remove the last owner");
      }
      this.db.prepare("DELETE FROM space_members WHERE space_id = ? AND user_id = ?").run(spaceId, userId);
      this.revokeAppTokensForSpace(userId, spaceId);
      // an affected user's sessions pointing at this space fall back to their personal space
      const personal = this.personalSpaceOf(userId);
      this.db.prepare("UPDATE sessions SET active_space_id = ? WHERE active_space_id = ? AND user_id = ?").run(personal?.id ?? null, spaceId, userId);
      return true;
    });
  }
}

function sessionFrom(r: Row): SessionRow {
  return {
    id: r.id as number,
    userId: r.user_id as number,
    csrfToken: r.csrf_token as string,
    activeSpaceId: (r.active_space_id as number | null) ?? null,
    expiresAt: r.expires_at as number,
    lastSeenAt: r.last_seen_at as number,
    createdAt: r.created_at as number,
  };
}
