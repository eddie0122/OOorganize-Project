/**
 * Single pure permission path for OOorganize. Every read/write in Phase 1 and
 * later phases goes through `can()`; no parallel permission checks exist.
 */

/** Phase 1 roles; `auth.ts` has no role export yet, so this is the canonical union. */
export type WorkspaceRole = "owner" | "member";

export interface AuthUser {
  readonly userId: string;
  readonly workspaceId: string;
  readonly role: WorkspaceRole;
}

/** Phase 1 action set. Later phases add actions here while keeping `can()` as the single path. */
export type Action =
  | "workspace.read"
  | "workspace.update"
  | "workspace.manage_members"
  | "page.read"
  | "page.create"
  | "page.update"
  | "page.move"
  | "page.delete"
  | "page.restore"
  | "page.delete_permanent"
  | "page.favorite"
  | "file.read"
  | "file.create"
  | "file.delete"
  | "search.read";

/**
 * `inTrash: true` means the item is in trash; absent/false (or any stray value)
 * means active. Phase 3 sharing levels will add optional sharing fields and
 * rules here, evaluated inside this same `can()` function.
 */
export type Resource =
  | { readonly type: "workspace"; readonly workspaceId: string }
  | { readonly type: "page"; readonly workspaceId: string; readonly inTrash?: boolean }
  | { readonly type: "file"; readonly workspaceId: string; readonly inTrash?: boolean };

/** Validates an untrusted role value; only `"owner"` and `"member"` are accepted. */
export function isWorkspaceRole(role: unknown): role is WorkspaceRole {
  return role === "owner" || role === "member";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Pure, synchronous, deny-by-default permission check. Uses only its runtime
 * arguments (no DB, session, cache or mutation) and never throws on cast input.
 */
export function can(
  user: AuthUser | null | undefined,
  action: Action,
  resource: Resource,
): boolean {
  if (
    user === null ||
    user === undefined ||
    typeof user !== "object" ||
    !isNonEmptyString(user.userId) ||
    !isNonEmptyString(user.workspaceId) ||
    !isWorkspaceRole(user.role)
  ) {
    return false;
  }
  if (
    resource === null ||
    resource === undefined ||
    typeof resource !== "object" ||
    !isNonEmptyString(resource.workspaceId) ||
    resource.workspaceId !== user.workspaceId
  ) {
    return false;
  }

  const isTrashed = "inTrash" in resource && resource.inTrash === true;

  if (user.role === "owner") {
    switch (action) {
      case "workspace.read":
      case "workspace.update":
      case "workspace.manage_members":
      case "search.read":
        return resource.type === "workspace";
      case "page.read":
      case "page.create":
      case "page.update":
      case "page.move":
      case "page.delete":
      case "page.restore":
      case "page.delete_permanent":
      case "page.favorite":
        return resource.type === "page";
      case "file.read":
      case "file.create":
      case "file.delete":
        return resource.type === "file";
      default:
        return false;
    }
  }

  switch (action) {
    case "workspace.read":
    case "search.read":
      return resource.type === "workspace";
    case "workspace.update":
    case "workspace.manage_members":
      return false;
    case "page.read":
      return resource.type === "page";
    case "page.create":
    case "page.update":
    case "page.move":
    case "page.favorite":
    case "page.delete":
      return resource.type === "page" && !isTrashed;
    case "page.restore":
      return resource.type === "page" && isTrashed;
    case "page.delete_permanent":
      return false;
    case "file.read":
    case "file.create":
    case "file.delete":
      return resource.type === "file" && !isTrashed;
    default:
      return false;
  }
}
