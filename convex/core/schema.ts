import { defineTable } from "convex/server";
import { v } from "convex/values";

/** M00 Foundation tables. Composed into convex/schema.ts. */

export const planValidator = v.union(
  v.literal("starter"),
  v.literal("growth"),
  v.literal("premium"),
  v.literal("internal"),
);

export const memberRoleValidator = v.union(v.literal("owner"), v.literal("member"));

export const staffRoleValidator = v.union(
  v.literal("writer"),
  v.literal("editor"),
  v.literal("admin"),
);

export const settingScopeValidator = v.union(
  v.literal("global"),
  v.literal("plan"),
  v.literal("org"),
  v.literal("site"),
);

export const coreTables = {
  organizations: defineTable({
    name: v.string(),
    createdBy: v.id("users"),
    plan: planValidator,
    billingStatus: v.union(
      v.literal("trial"),
      v.literal("active"),
      v.literal("past_due"),
      v.literal("cancelled"),
    ),
    aiBudgetMonthlyUsd: v.number(),
    createdAt: v.number(),
    deletedAt: v.optional(v.number()),
  }),

  /**
   * App users. Created by Convex Auth's createUser callback (core/users.ts); credentials and
   * verified emails live in the auth components. `email` is a copy of the primary verified
   * email, refreshed on every sign-in, for staff lookups.
   */
  users: defineTable({
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    isStaff: v.boolean(),
    /** Set only for staff. Admins may access every org; writers/editors only assigned orgs. */
    staffRole: v.optional(staffRoleValidator),
    /** The client org the user is working in (portal). Membership is re-checked on every call. */
    activeOrgId: v.optional(v.id("organizations")),
    createdAt: v.number(),
    lastSignInAt: v.optional(v.number()),
  })
    .index("by_email", ["email"])
    .index("by_isStaff", ["isStaff"]),

  /** A user's role in a client workspace (created by core.orgs.create; invites come with M14). */
  memberships: defineTable({
    orgId: v.id("organizations"),
    userId: v.id("users"),
    role: memberRoleValidator,
  })
    .index("by_org", ["orgId"])
    .index("by_user_org", ["userId", "orgId"]),

  /** Which client orgs a non-admin staff user may work on. */
  staffAssignments: defineTable({
    userId: v.id("users"),
    orgId: v.id("organizations"),
  })
    .index("by_user_org", ["userId", "orgId"])
    .index("by_org", ["orgId"]),

  /** Encrypted secrets (AES-256-GCM). Never returned to clients. */
  credentials: defineTable({
    orgId: v.id("organizations"),
    kind: v.string(),
    ciphertext: v.bytes(),
    iv: v.bytes(),
    keyVersion: v.number(),
    createdAt: v.number(),
    rotatedAt: v.optional(v.number()),
  })
    .index("by_org", ["orgId"])
    .index("by_keyVersion", ["keyVersion"]),

  settings: defineTable({
    scope: settingScopeValidator,
    /** plan key, orgId or siteId; absent for global. */
    scopeId: v.optional(v.string()),
    key: v.string(),
    value: v.any(),
    updatedBy: v.optional(v.id("users")),
    updatedAt: v.number(),
  }).index("by_scope_key", ["scope", "scopeId", "key"]),

  /**
   * Which org owns an uploaded file. Storage ids carry no owner, so the first org to attach an
   * upload claims it (lib/uploads.ts); another org can never attach or delete it.
   */
  uploads: defineTable({
    orgId: v.id("organizations"),
    storageId: v.id("_storage"),
    purpose: v.string(),
    createdAt: v.number(),
  }).index("by_storageId", ["storageId"]),

  auditLog: defineTable({
    orgId: v.optional(v.id("organizations")),
    actorId: v.optional(v.id("users")),
    actor: v.union(v.literal("user"), v.literal("system")),
    action: v.string(),
    entity: v.string(),
    entityId: v.string(),
    before: v.optional(v.any()),
    after: v.optional(v.any()),
    at: v.number(),
  })
    .index("by_org_at", ["orgId", "at"])
    .index("by_entity", ["entity", "entityId"]),
};
