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
- The no-consent initial-upload path rechecks business data and pending outbox entries in the same IndexedDB transaction that prepares its recovery snapshot. Data arriving after the first cloud/local classification stops the upload and requests explicit consent. Recreating a cloud tombstone emits `restore`, and a delayed older feed event cannot replace a newer acknowledged server revision.
- Upload acknowledgment removes only outbox entries at or before the captured local revision. New writes made while the upload is in flight remain queued. Upload operation IDs and full group operation IDs remain stable across a lost response; acknowledgment metadata and outbox deletion share one IndexedDB transaction.
- Pushes are complete groups ordered by local revision and operation index. Only persisted server revisions become `expectedServerRevision`; local revision values are never sent as server revisions. The server’s atomic replay result is checked before local outbox acknowledgment.
- Pull pages buffer full groups, including groups split over pages. A complete group’s V8 state, per-record server revisions, and cursor commit atomically. Cloud-origin changes do not create outbox entries. A concurrent local edit on the same record blocks the cursor and stores local/server versions for an explicit local-or-cloud choice; a changed resolution receives new operation/group IDs.
- `navigator.onLine`, login completion, local commits, app focus/resume, page restore, reconnection, and the manual button trigger a debounced, single-flight sync. An IndexedDB lease prevents concurrent tabs; transient failures use bounded exponential retry. Account signal aborts RPC work, and late responses cannot update the next account’s read model.

## Projection, privacy, and UI

Only the 18 V8 collections, `schemaVersion`, and the two academic context fields enter the initial snapshot. The projector rejects normalized credential/device-metadata keys and replaces inline/non-HTTPS student photos with an empty reference; it does not upload photo bytes, Gemini keys, tokens, auth/config state, storage metadata, device cache, or recovery data. Incoming empty photo references retain an existing device-local photo. S04 tombstones remain server-side revisions; a tombstone can only be restored through an explicit conflict resolution.

Settings displays sync state, last successful sync, pending count, initial consent/recovery choices, manual sync, conflict decisions, and copy-safe diagnostics. Diagnostics contain only status, pending/conflict counts, last-sync time, online state, and an allowlisted error code; they omit account identifiers, student names, and record payloads.

## Validation and blockers

Focused synthetic regression tests in `test/cloud-sync-s05.test.js` cover V8 projection, initial upload acknowledgment while local state changes, the consent race, restore operation classification, stale feed echoes, cloud apply/photo preservation, explicit push/pull conflict choices, lost upload/push responses with stable IDs, empty-device download, and a bootstrap group split over 100-row pages. The existing offline-cache test and mocked account browser fixture remain unchanged.

`test/cloud-sync-s05.integration.js` and `.github/workflows/supabase-sync-integration.yml` add an end-to-end test against a fresh local Supabase instance. It applies the repository's S04 migration, uses the vendored Supabase SDK and real RPCs, and creates only synthetic accounts/data. The scenario covers two-account isolation, same-account device upload/download, all V8 collections, a 120-entry initial group across pull pages, concurrent updates/conflict resolution, offline/reconnect, response loss after commit and identical retry, tombstone delete/restore, local photo retention, and final local/cloud equivalence. The `.integration.js` suffix keeps it out of the default `test/*.test.js` regression glob.

**Validated on code revision `f23edf855c10299a48d5ac603997688ac3861b5b`:** [GuruPJOK Regression Tests](https://github.com/dzenpenjas/pjok-teacher-assistant/actions/runs/48231563752) passed Storage regression and the full suite. [S05 Disposable Supabase Integration](https://github.com/dzenpenjas/pjok-teacher-assistant/actions/runs/48231563634) passed all assertions against a freshly migrated local Supabase instance, including account isolation, two-device sync, all 18 collections, page-split initial upload, offline/reconnect, lost-response idempotent retry, explicit conflict resolution, delete/restore, photo protection, and final local/cloud equivalence. The unchanged [S04 SQL Contract Tests](https://github.com/dzenpenjas/pjok-teacher-assistant/actions/runs/48231728455) also passed against disposable Supabase. No production Supabase endpoint or real student data was used.

Node/npm and local Supabase/Docker are not installed in this worktree, so validation ran in GitHub Actions rather than locally.

**Known rollout risk:** explicit choices are implemented for initial cloud replacement and push/pull conflicts. A failed V8 integrity/invariant check aborts conflict resolution and retains the conflict and recovery copies; it does not attempt field-wise merging or LWW. Browser/device validation, multi-tab stress, logout-during-network, backup/restore round-trip, and the full set of requested edge-case regressions remain pending execution. Initial cloud replacement recovery is device-local and is not a portable backup, so export a separate JSON backup before choosing it if a portable copy is needed.
