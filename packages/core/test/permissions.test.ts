import {
  type Action,
  type AuthUser,
  can,
  isWorkspaceRole,
  type Resource,
  type WorkspaceRole,
} from "@ooorganize/core";
import { describe, expect, it } from "vitest";

const owner: AuthUser = Object.freeze({ userId: "u-owner", workspaceId: "ws-1", role: "owner" });
const member: AuthUser = Object.freeze({ userId: "u-member", workspaceId: "ws-1", role: "member" });
const otherOwner: AuthUser = Object.freeze({
  userId: "u-owner-2",
  workspaceId: "ws-2",
  role: "owner",
});
const otherMember: AuthUser = Object.freeze({
  userId: "u-member-2",
  workspaceId: "ws-2",
  role: "member",
});

const workspace: Resource = Object.freeze({ type: "workspace", workspaceId: "ws-1" });
const activePage: Resource = Object.freeze({
  type: "page",
  workspaceId: "ws-1",
  inTrash: false,
});
const trashedPage: Resource = Object.freeze({ type: "page", workspaceId: "ws-1", inTrash: true });
const activeFile: Resource = Object.freeze({
  type: "file",
  workspaceId: "ws-1",
  inTrash: false,
});
const trashedFile: Resource = Object.freeze({ type: "file", workspaceId: "ws-1", inTrash: true });
const otherWorkspace: Resource = Object.freeze({ type: "workspace", workspaceId: "ws-2" });

const ACTIONS: readonly Action[] = [
  "workspace.read",
  "workspace.update",
  "workspace.manage_members",
  "page.read",
  "page.create",
  "page.update",
  "page.move",
  "page.delete",
  "page.restore",
  "page.delete_permanent",
  "page.favorite",
  "file.read",
  "file.create",
  "file.delete",
  "search.read",
];
const WORKSPACE_ACTIONS: readonly Action[] = [
  "workspace.read",
  "workspace.update",
  "workspace.manage_members",
  "search.read",
];
const PAGE_ACTIONS: readonly Action[] = [
  "page.read",
  "page.create",
  "page.update",
  "page.move",
  "page.delete",
  "page.restore",
  "page.delete_permanent",
  "page.favorite",
];
const FILE_ACTIONS: readonly Action[] = ["file.read", "file.create", "file.delete"];

const ALL_WS1_RESOURCES: readonly Resource[] = [
  workspace,
  activePage,
  trashedPage,
  activeFile,
  trashedFile,
];

describe("Phase 1 action matrix", () => {
  it("covers every Action exactly once across workspace, page and file groups", () => {
    expect([...WORKSPACE_ACTIONS, ...PAGE_ACTIONS, ...FILE_ACTIONS].sort()).toEqual(
      [...ACTIONS].sort(),
    );
  });
});

describe("anonymous deny-by-default", () => {
  it("denies every action on every resource shape for null and undefined actors", () => {
    for (const actor of [null, undefined]) {
      for (const resource of ALL_WS1_RESOURCES) {
        for (const action of ACTIONS) {
          expect(can(actor, action, resource)).toBe(false);
        }
      }
    }
  });
});

describe("member rules in the matching workspace", () => {
  const expectedAllowed: ReadonlyArray<readonly [Resource, ReadonlySet<Action>]> = [
    [workspace, new Set<Action>(["workspace.read", "search.read"])],
    [
      activePage,
      new Set<Action>([
        "page.read",
        "page.create",
        "page.update",
        "page.move",
        "page.favorite",
        "page.delete",
      ]),
    ],
    [trashedPage, new Set<Action>(["page.read", "page.restore"])],
    [activeFile, new Set<Action>(["file.read", "file.create", "file.delete"])],
    [trashedFile, new Set<Action>()],
  ];

  it("allows and denies every action for each workspace, page and file resource shape", () => {
    for (const [resource, allowed] of expectedAllowed) {
      for (const action of ACTIONS) {
        expect(can(member, action, resource)).toBe(allowed.has(action));
      }
    }
  });

  it("denies workspace.update and workspace.manage_members", () => {
    expect(can(member, "workspace.update", workspace)).toBe(false);
    expect(can(member, "workspace.manage_members", workspace)).toBe(false);
  });

  it("allows workspace.read and search.read", () => {
    expect(can(member, "workspace.read", workspace)).toBe(true);
    expect(can(member, "search.read", workspace)).toBe(true);
  });

  it("allows active page editing but denies those actions on trashed pages", () => {
    for (const action of [
      "page.create",
      "page.update",
      "page.move",
      "page.favorite",
      "page.delete",
    ] as const) {
      expect(can(member, action, activePage)).toBe(true);
      expect(can(member, action, trashedPage)).toBe(false);
    }
    expect(can(member, "page.read", activePage)).toBe(true);
    expect(can(member, "page.read", trashedPage)).toBe(true);
  });

  it("allows page.restore only on trashed pages and denies page.delete_permanent always", () => {
    expect(can(member, "page.restore", trashedPage)).toBe(true);
    expect(can(member, "page.restore", activePage)).toBe(false);
    expect(can(member, "page.delete_permanent", activePage)).toBe(false);
    expect(can(member, "page.delete_permanent", trashedPage)).toBe(false);
  });

  it("allows file actions on active files and denies them on trashed files", () => {
    for (const action of FILE_ACTIONS) {
      expect(can(member, action, activeFile)).toBe(true);
      expect(can(member, action, trashedFile)).toBe(false);
    }
  });
});

describe("owner rules in the matching workspace", () => {
  const expectedAllowed: ReadonlyArray<readonly [Resource, ReadonlySet<Action>]> = [
    [workspace, new Set<Action>(WORKSPACE_ACTIONS)],
    [activePage, new Set<Action>(PAGE_ACTIONS)],
    [trashedPage, new Set<Action>(PAGE_ACTIONS)],
    [activeFile, new Set<Action>(FILE_ACTIONS)],
    [trashedFile, new Set<Action>(FILE_ACTIONS)],
  ];

  it("allows every action on its matching resource type, including trashed items", () => {
    for (const [resource, allowed] of expectedAllowed) {
      for (const action of ACTIONS) {
        expect(can(owner, action, resource)).toBe(allowed.has(action));
      }
    }
  });

  it("allows management, search and trashed page/file operations", () => {
    expect(can(owner, "workspace.update", workspace)).toBe(true);
    expect(can(owner, "workspace.manage_members", workspace)).toBe(true);
    expect(can(owner, "search.read", workspace)).toBe(true);
    expect(can(owner, "page.read", trashedPage)).toBe(true);
    expect(can(owner, "page.restore", trashedPage)).toBe(true);
    expect(can(owner, "page.delete_permanent", trashedPage)).toBe(true);
    for (const action of FILE_ACTIONS) {
      expect(can(owner, action, trashedFile)).toBe(true);
    }
  });
});

describe("cross-workspace denial", () => {
  it("denies every ws-1 action for owner and member actors on ws-2", () => {
    for (const actor of [otherOwner, otherMember]) {
      for (const resource of ALL_WS1_RESOURCES) {
        for (const action of ACTIONS) {
          expect(can(actor, action, resource)).toBe(false);
        }
      }
    }
  });

  it("allows the same actors on their own ws-2 workspace resource", () => {
    expect(can(otherOwner, "workspace.update", otherWorkspace)).toBe(true);
    expect(can(otherMember, "workspace.read", otherWorkspace)).toBe(true);
  });
});

describe("default-deny robustness", () => {
  it("denies unknown action strings without throwing", () => {
    for (const action of [
      "page.explode",
      "workspace.delete",
      "",
      undefined,
      123,
    ] as unknown as Action[]) {
      expect(can(owner, action, activePage)).toBe(false);
      expect(can(member, action, workspace)).toBe(false);
    }
  });

  it("denies unknown, empty or nullish resources without throwing", () => {
    const resources = [
      { type: "block", workspaceId: "ws-1" },
      {},
      null,
      undefined,
      42,
      { type: "page", workspaceId: 123 },
    ] as unknown as Resource[];
    for (const resource of resources) {
      for (const actor of [owner, member]) {
        for (const action of ACTIONS) {
          expect(can(actor, action, resource)).toBe(false);
        }
      }
    }
  });

  it("enforces strict action/resource type matching", () => {
    expect(can(owner, "workspace.read", activePage)).toBe(false);
    expect(can(owner, "workspace.update", activeFile)).toBe(false);
    expect(can(owner, "workspace.manage_members", trashedPage)).toBe(false);
    expect(can(owner, "search.read", workspace)).toBe(true);
    expect(can(owner, "search.read", activePage)).toBe(false);
    expect(can(member, "search.read", activeFile)).toBe(false);
    expect(can(member, "page.read", workspace)).toBe(false);
    expect(can(member, "page.read", activeFile)).toBe(false);
    expect(can(owner, "page.read", activeFile)).toBe(false);
    expect(can(member, "file.read", activePage)).toBe(false);
    expect(can(member, "file.read", workspace)).toBe(false);
    expect(can(owner, "file.delete", trashedPage)).toBe(false);
  });

  it("denies invalid runtime roles", () => {
    for (const role of [
      "admin",
      "OWNER",
      "",
      undefined,
      null,
      1,
      {},
    ] as unknown as WorkspaceRole[]) {
      expect(can({ userId: "u-1", workspaceId: "ws-1", role }, "page.read", activePage)).toBe(
        false,
      );
      expect(can({ userId: "u-1", workspaceId: "ws-1", role }, "workspace.read", workspace)).toBe(
        false,
      );
    }
  });

  it("denies malformed actors without throwing", () => {
    const actors = [
      {},
      { userId: "", workspaceId: "ws-1", role: "owner" },
      { workspaceId: "ws-1", role: "owner" },
      { userId: 123, workspaceId: "ws-1", role: "owner" },
      { userId: "u-1", workspaceId: "", role: "owner" },
      { userId: "u-1", role: "owner" },
      { userId: "u-1", workspaceId: 123, role: "owner" },
      "u-owner",
      42,
      [],
    ] as unknown as AuthUser[];
    for (const actor of actors) {
      for (const resource of ALL_WS1_RESOURCES) {
        for (const action of ACTIONS) {
          expect(can(actor, action, resource)).toBe(false);
        }
      }
    }
  });

  it("denies missing, empty or non-string resource workspaceId without throwing", () => {
    const resources = [
      { type: "page" },
      { type: "page", workspaceId: "" },
      { type: "page", workspaceId: 123 },
      { type: "file", workspaceId: null },
      { type: "workspace", workspaceId: undefined },
    ] as unknown as Resource[];
    for (const resource of resources) {
      for (const action of ACTIONS) {
        expect(can(owner, action, resource)).toBe(false);
        expect(can(member, action, resource)).toBe(false);
      }
    }
  });

  it("treats only inTrash === true as trashed", () => {
    const undefinedTrash = {
      type: "page",
      workspaceId: "ws-1",
      inTrash: undefined,
    } as unknown as Resource;
    expect(can(member, "page.create", undefinedTrash)).toBe(true);
    expect(can(member, "page.restore", undefinedTrash)).toBe(false);

    for (const stray of ["true", 1, {}, null] as unknown as boolean[]) {
      const page = { type: "page", workspaceId: "ws-1", inTrash: stray } as unknown as Resource;
      const file = { type: "file", workspaceId: "ws-1", inTrash: stray } as unknown as Resource;
      expect(can(member, "page.restore", page)).toBe(false);
      expect(can(member, "page.update", page)).toBe(true);
      expect(can(member, "file.delete", file)).toBe(true);
      expect(can(owner, "page.delete_permanent", page)).toBe(true);
    }
  });

  it("ignores unknown extra properties", () => {
    const extraPage = {
      type: "page",
      workspaceId: "ws-1",
      inTrash: false,
      sharingLevel: "public",
    } as unknown as Resource;
    expect(can(member, "page.read", extraPage)).toBe(true);
    expect(can(member, "page.restore", extraPage)).toBe(false);
  });
});

describe("isWorkspaceRole", () => {
  it("accepts only owner and member", () => {
    expect(isWorkspaceRole("owner")).toBe(true);
    expect(isWorkspaceRole("member")).toBe(true);
    for (const value of ["admin", "OWNER", "", undefined, null, 1, true, {}, []]) {
      expect(isWorkspaceRole(value)).toBe(false);
    }
  });
});

describe("purity", () => {
  it("returns identical results on repeated calls and does not mutate inputs", () => {
    const actorSnapshot = JSON.stringify(owner);
    const memberSnapshot = JSON.stringify(member);
    const resourceSnapshots = ALL_WS1_RESOURCES.map((resource) => JSON.stringify(resource));

    for (const actor of [owner, member]) {
      for (const resource of ALL_WS1_RESOURCES) {
        for (const action of ACTIONS) {
          const first = can(actor, action, resource);
          expect(can(actor, action, resource)).toBe(first);
        }
      }
    }

    expect(JSON.stringify(owner)).toBe(actorSnapshot);
    expect(JSON.stringify(member)).toBe(memberSnapshot);
    expect(ALL_WS1_RESOURCES.map((resource) => JSON.stringify(resource))).toEqual(
      resourceSnapshots,
    );
  });
});
