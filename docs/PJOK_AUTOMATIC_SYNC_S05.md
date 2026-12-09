# S05 Automatic Cloud Sync

## Status and scope

S05 adds an IndexedDB-first sync client for the existing V8 workspace and the S04 RPCs. IndexedDB remains the operational source; Supabase is only the cross-device replica. S04 SQL, RLS, RPCs, V8 collections, scoring, AI, exports, and media storage are unchanged. The client calls no RPC while signed out or offline, and there is no service-worker/background sync after the app closes.

The client uses the migration at `supabase/migrations/20261209000000_s04_private_workspace_sync.sql` as its contract:

| RPC | Client request | Verified response fields |
| --- | --- | --- |
| `pjok_initialize_workspace()` | `{}` | `workspaceId`, `schemaVersion`, `serverCursor`, `initialUploadRequired` |
| `pjok_workspace_status()` | `{}` | `exists`, `workspaceId`, `schemaVersion`, `serverCursor`, `recordCount`, `initialUploadRequired` |
| `pjok_upload_initial(p_operation_id, p_snapshot)` | stable `p_operation_id`; sanitized V8 business snapshot | `status`, `workspaceId`, `serverCursor`, `recordCount`; `conflict` is not acknowledged |
| `pjok_push_mutation_group(p_mutation_group_id, p_mutations)` | complete outbox group; `expectedServerRevision` is distinct from local revisions | `status`, `mutationGroupId`, ordered `results` with group/index/size, record identity, revision, cursor, and deletion state; conflicts include current server payload/revision |
| `pjok_pull_changes(p_after_cursor, p_limit)` | persisted cursor and page limit 100 | ordered `changes`, `nextCursor`, `hasMore`, `serverCursor`; each change includes group boundaries and server revision |

No client uses S04 documentation-only signatures or direct table writes. The implementation and tests use the named PostgREST arguments and JSON field names above. S04 production deployment was not probed or contacted; deployed-project compatibility must be verified by the owner using a disposable Supabase environment before rollout.

## Safety and persistence

- Database version 3 reuses the existing `metadata`, `recovery`, `outbox`, and `workspaces` stores. It persists server cursor, per-record server revisions/tombstones, stable initial-upload operation ID/snapshot revision, status, and conflict summaries; there is no second storage engine.
- Initial states are classified before cloud writes. Local data + empty cloud requires an account-targeted consent action and a verified local recovery snapshot. Empty local + populated cloud pulls complete mutation groups before enabling outbox pushes. Empty + empty initializes with a V8 empty initial upload. Both populated without a baseline stops for an explicit cloud-replacement choice; the local workspace and pending outbox are first preserved in local recovery.
- Upload acknowledgment removes only outbox entries at or before the captured local revision. New writes made while the upload is in flight remain queued. Upload operation IDs and full group operation IDs remain stable across a lost response; acknowledgment metadata and outbox deletion share one IndexedDB transaction.
- Pushes are complete groups ordered by local revision and operation index. Only persisted server revisions become `expectedServerRevision`; local revision values are never sent as server revisions. The server’s atomic replay result is checked before local outbox acknowledgment.
- Pull pages buffer full groups, including groups split over pages. A complete group’s V8 state, per-record server revisions, and cursor commit atomically. Cloud-origin changes do not create outbox entries. A concurrent local edit on the same record blocks the cursor and stores local/server versions for an explicit local-or-cloud choice; a changed resolution receives new operation/group IDs.
- `navigator.onLine`, login completion, local commits, app focus/resume, page restore, reconnection, and the manual button trigger a debounced, single-flight sync. An IndexedDB lease prevents concurrent tabs; transient failures use bounded exponential retry. Account signal aborts RPC work, and late responses cannot update the next account’s read model.

## Projection, privacy, and UI

Only the 18 V8 collections, `schemaVersion`, and the two academic context fields enter the initial snapshot. The projector rejects normalized credential/device-metadata keys and replaces inline/non-HTTPS student photos with an empty reference; it does not upload photo bytes, Gemini keys, tokens, auth/config state, storage metadata, device cache, or recovery data. Incoming empty photo references retain an existing device-local photo. S04 tombstones remain server-side revisions; a tombstone can only be restored through an explicit conflict resolution.

Settings displays sync state, last successful sync, pending count, initial consent/recovery choices, manual sync, conflict decisions, and copy-safe diagnostics. Diagnostics contain only status, pending/conflict counts, last-sync time, online state, and an allowlisted error code; they omit account identifiers, student names, and record payloads.

## Validation and blockers

Focused synthetic regression tests were added in `test/cloud-sync-s05.test.js` for V8 projection, initial upload acknowledgment while local state changes, cloud apply/photo preservation, explicit push/pull conflict choices, lost upload/push responses with stable IDs, empty-device download, and a bootstrap group split over 100-row pages. `test/report-offline-cache.test.js` checks the new service-worker asset; the account browser fixture uses mocked RPCs.

**Not run:** Node/npm are not installed in this worktree environment, so application regression, lint, build, and the new tests have no execution result here. No local Supabase CLI/Postgres/Docker test environment was started, and no production Supabase endpoint was contacted. Do not treat this implementation as deployment-verified until the existing GitHub App Regression and SQL Contract Tests run on the final branch and the exact client RPC contract is exercised against disposable Supabase.

**Known rollout risk:** explicit choices are implemented for initial cloud replacement and push/pull conflicts. A failed V8 integrity/invariant check aborts conflict resolution and retains the conflict and recovery copies; it does not attempt field-wise merging or LWW. Browser/device validation, multi-tab stress, logout-during-network, backup/restore round-trip, and the full set of requested edge-case regressions remain pending execution. Initial cloud replacement recovery is device-local and is not a portable backup, so export a separate JSON backup before choosing it if a portable copy is needed.
