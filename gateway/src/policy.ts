// Pure authorization policy. No I/O, so it is unit-testable and has one place to audit.
export type SpaceRole = "owner" | "editor";
export type UserRole = "admin" | "member";

export interface Principal {
  userId: number;
  role: UserRole;
  disabled: boolean;
}

export interface SpaceInfo {
  id: number;
  kind: "personal" | "shared";
  ownerUserId: number;
  archived: boolean;
}

export type Action =
  | "space.use" //        open the space's Paseo UI/API through the gateway
  | "space.members.read"
  | "space.members.manage" // share / unshare / change roles
  | "space.rename"
  | "space.archive"
  | "space.delete";

const ROLE_ACTIONS: Record<SpaceRole, ReadonlySet<Action>> = {
  owner: new Set<Action>([
    "space.use",
    "space.members.read",
    "space.members.manage",
    "space.rename",
    "space.archive",
    "space.delete",
  ]),
  editor: new Set<Action>(["space.use", "space.members.read"]),
};

/**
 * Decide whether `who` may perform `action` on `space`, given their membership role (or null).
 * Deny by default. Admin rights are management rights only: an admin gets NO implicit access to a
 * space's contents (space.use); they can see space metadata via the admin API, and every such access is audited.
 */
export function can(who: Principal, space: SpaceInfo, membership: SpaceRole | null, action: Action): boolean {
  if (who.disabled) return false;
  if (space.archived && action === "space.use") return false;
  if (space.kind === "personal") {
    // Personal spaces are strictly single-owner: never shareable, whatever the membership table says.
    if (action === "space.members.manage" || action === "space.members.read") return who.userId === space.ownerUserId;
    return who.userId === space.ownerUserId && ROLE_ACTIONS.owner.has(action);
  }
  if (membership === null) return false;
  return ROLE_ACTIONS[membership].has(action);
}
