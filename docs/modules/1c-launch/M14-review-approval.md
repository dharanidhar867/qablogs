# M14: Review & Approval

**Purpose:** the human checkpoints. Editors review in the admin console, clients review in the portal, with anchored comments, approve or request changes, approval policies, reminders and the T−1 fallback.

**Depends on:** M00 (audit), M03 (approval policy), M10 (posts, versions, revise), M13 (report), Resend for email. **Used by:** M10 (continuation), M15 (approved version).

**Architecture ref:** [architecture.md §14](../../architecture/architecture.md)

---

## Tables

```ts
comments: defineTable({
  orgId: v.id("organizations"), postId: v.id("posts"), versionId: v.id("postVersions"),
  threadId: v.optional(v.id("comments")),            // replies point to root
  anchor: v.optional(v.object({ paragraphId: v.string(), start: v.number(), end: v.number(), quote: v.string() })),
  body: v.string(), authorId: v.id("users"), authorRole: v.string(),
  resolved: v.boolean(), resolvedInVersionId: v.optional(v.id("postVersions")), createdAt: v.number(),
}).index("by_post", ["postId"]).index("by_thread", ["threadId"]),

notifications: defineTable({
  orgId: v.id("organizations"), userId: v.optional(v.id("users")), email: v.optional(v.string()),
  kind: v.string(), entityId: v.string(), channel: v.union(v.literal("email"), v.literal("in_app")),
  status: v.union(v.literal("queued"), v.literal("sent"), v.literal("failed")), sentAt: v.optional(v.number()),
  dedupeKey: v.string(),
}).index("by_dedupe", ["dedupeKey"]).index("by_user_status", ["userId", "status"]),
```

Paragraph IDs: M11's renderer adds stable `data-pid` attributes (hash of section path + index), so anchors survive minor revisions. If an anchor's quote is no longer found, the comment is shown as "outdated" with its original quote.

## Functions

| Function | Type | Description |
| --- | --- | --- |
| `review.editor.approve` | staffMutation | `editor_review`/`needs_editor` → `client_review` (or `approved` if policy auto); audited |
| `review.editor.sendBack` | staffMutation | → `revising` with editor notes as the revision request |
| `review.client.preview` | orgQuery | rendered HTML of `currentVersionId`, meta snippet preview, social card, images, comments |
| `review.client.comment` / `reply` / `resolve` | orgMutation | anchored comments; staff can reply too |
| `review.client.approve` | orgMutation | sets `approvedVersionId = currentVersionId` (rejects if the version changed since the client loaded it: optimistic check), status `approved`; audited |
| `review.client.requestChanges` | orgMutation | unresolved comments on the current version → revision request → status `changes_requested` → starts continuation workflow (M10 revise → M11 → M13 → back to `client_review`) |
| `review.client.rejectTopic` | orgMutation | post `cancelled`, topic `rejected`, slot refilled from backlog (M08) |
| `review.policy.tick` | internalMutation (scheduled per post) | at T−2 reminder; at T−1 apply policy: `auto_after_days` / `auto_*` → approve (audited as system); `every_post` → hold: swap slot with the next approved post if one exists, else mark slot `skipped` and notify |
| `notify.send` | internalAction | Resend email from templates (post ready, reminder, published, failed), deduped by `dedupeKey` |

## UI

- **Portal "Review" page:** post preview (desktop/mobile toggle), Google snippet preview, comment sidebar, Approve / Request changes buttons, version selector (read-only for older versions).
- **Portal topic calendar** (M08) handles topic approvals.
- **Admin queue:** `needs_editor`, `editor_review` and `brief_review` lists sorted by due date, with QC report side by side.

## Env vars

`RESEND_API_KEY`, `EMAIL_FROM`

## Acceptance criteria

- [ ] Approving publishes exactly the approved version even if an editor edits afterwards (the edit creates a new version and returns the post to `client_review`).
- [ ] Comments made on version 3 still show correctly on version 4 when the paragraph is unchanged.
- [ ] T−1 policy applies correctly for each policy type (tests with fake time).
- [ ] No duplicate reminder emails (dedupe key).

## Task checklist

- [ ] **M14.1** comments + notifications tables
- [ ] **M14.2** Stable paragraph IDs in renderer (coordinate with M11)
- [ ] **M14.3** Client preview query + review UI
- [ ] **M14.4** Anchored comments + threads
- [ ] **M14.5** Approve (optimistic version check) + request changes → continuation workflow
- [ ] **M14.6** Policy tick scheduling + T−1 fallback
- [ ] **M14.7** Email templates + notify action
- [ ] **M14.8** Admin review queues
