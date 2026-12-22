import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// NOTE: drizzle-orm 0.45.4 cannot express `COLLATE "C"` on a column, so the
// `pages.position` collation is applied in the generated migration with
// `ALTER TABLE pages ALTER COLUMN position TYPE text COLLATE "C"` before the
// indexes are created. See packages/db/migrations.

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
  fromDriver(value: Uint8Array): Uint8Array {
    // node-postgres returns a Buffer (a Uint8Array subclass); copy it into a
    // plain Uint8Array so both drivers return the same shape. PGlite already
    // returns a plain Uint8Array; the copy keeps the contract uniform.
    return new Uint8Array(value);
  },
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
};

function newId(): string {
  return randomUUID();
}

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().$defaultFn(newId),
    email: text("email").notNull(),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    ...timestamps,
  },
  (table) => [uniqueIndex("users_email_lower_key").on(sql`lower(${table.email})`)],
);

export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey().$defaultFn(newId),
  name: text("name").notNull(),
  icon: jsonb("icon"),
  ...timestamps,
});

export const pages = pgTable(
  "pages",
  {
    id: uuid("id").primaryKey().$defaultFn(newId),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    parentType: text("parent_type").notNull(),
    // No foreign key: a page can live under a workspace, page, block or data
    // source, so this column points at different tables.
    parentId: uuid("parent_id"),
    // Fractional-index string; sorted by byte value via COLLATE "C" (see the
    // note at the top of this file and the generated migration).
    position: text("position").notNull(),
    title: jsonb("title").notNull().default(sql`'[]'::jsonb`),
    icon: jsonb("icon"),
    cover: jsonb("cover"),
    properties: jsonb("properties").notNull().default(sql`'{}'::jsonb`),
    inTrash: boolean("in_trash").notNull().default(false),
    trashedAt: timestamp("trashed_at", { withTimezone: true, mode: "date" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    lastEditedBy: uuid("last_edited_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    lastEditedAt: timestamp("last_edited_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "pages_parent_type_check",
      sql`${table.parentType} in ('workspace', 'page', 'block', 'data_source')`,
    ),
    check(
      "pages_parent_id_check",
      sql`(${table.parentType} = 'workspace') = (${table.parentId} is null)`,
    ),
    index("pages_workspace_parent_idx").on(
      table.workspaceId,
      table.parentType,
      table.parentId,
      table.position,
    ),
    index("pages_parent_id_idx").on(table.parentId),
  ],
);

export const documents = pgTable("documents", {
  pageId: uuid("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  state: bytea("state").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

export const blocks = pgTable(
  "blocks",
  {
    // No default: the id comes from the Yjs document.
    id: uuid("id").primaryKey(),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // No foreign key: rewritten in bulk when a block moves.
    parentBlockId: uuid("parent_block_id"),
    position: integer("position").notNull(),
    type: text("type").notNull(),
    data: jsonb("data").notNull().default(sql`'{}'::jsonb`),
    plainText: text("plain_text").notNull().default(""),
    hasChildren: boolean("has_children").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    lastEditedBy: uuid("last_edited_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    lastEditedAt: timestamp("last_edited_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("blocks_page_parent_idx").on(table.pageId, table.parentBlockId, table.position),
  ],
);

export const passwordCredentials = pgTable("password_credentials", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  passwordHash: text("password_hash").notNull(),
  ...timestamps,
});

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().$defaultFn(newId),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("sessions_token_hash_key").on(table.tokenHash),
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_expires_at_idx").on(table.expiresAt),
  ],
);

export const workspaceMemberships = pgTable(
  "workspace_memberships",
  {
    id: uuid("id").primaryKey().$defaultFn(newId),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("workspace_memberships_workspace_user_key").on(table.workspaceId, table.userId),
    index("workspace_memberships_user_id_idx").on(table.userId),
    check("workspace_memberships_role_check", sql`${table.role} in ('owner', 'member')`),
    // Phase 1 single bootstrap owner; relaxable later when multi-owner/team sharing arrives.
    uniqueIndex("workspace_memberships_single_owner_idx")
      .on(table.role)
      .where(sql`${table.role} = 'owner'`),
  ],
);

export const files = pgTable(
  "files",
  {
    id: uuid("id").primaryKey().$defaultFn(newId),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pageId: uuid("page_id").references(() => pages.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    storageKey: text("storage_key").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    checksum: text("checksum").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("files_storage_key_key").on(table.storageKey),
    index("files_workspace_page_idx").on(table.workspaceId, table.pageId),
    index("files_created_by_idx").on(table.createdBy),
    check("files_size_bytes_check", sql`${table.sizeBytes} >= 0`),
  ],
);

export const pageFavorites = pgTable(
  "page_favorites",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.pageId] }),
    index("page_favorites_page_id_idx").on(table.pageId),
    index("page_favorites_user_created_idx").on(table.userId, table.createdAt),
  ],
);
