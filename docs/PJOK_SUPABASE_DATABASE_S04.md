# S04 Supabase business database and RLS

Status: **Reviewable design and migration; not applied to any Supabase project.**

## Contract audit

The S04 schema was derived from the implementation at the current `main` baseline and these standards:

- `PJOK_STORAGE_CLOUD_SYNC_STANDARD_V1.md`
- `PJOK_INDEXEDDB_STORAGE_S02.md`
- `PJOK_SUPABASE_AUTH_S03.md`

`src/data/schema.js` defines schema V8 and 18 collections: `schools`, `academicYears`, `semesters`, `teachers`, `classes`, `students`, `studentNotes`, `studentTags`, `sessions`, `schedules`, `attendanceRecords`, `sessionActivities`, `assessmentDefinitions`, `assessmentSessions`, `assessmentResults`, `growthRecords`, `studentObservations`, and `studentReports`. Records retain their existing string IDs; the server primary key is `(workspace_id, collection_name, record_id)`. The S02 outbox also represents `activeAcademicYearId` and `activeSemesterId` as two `academicContext` changes, so S04 stores those two fields as context records rather than treating UI state as business data.

The IndexedDB outbox groups one local transaction with `mutationGroupId`, per-entry `operationId`, `baseRevision`, and `localRevision`. Those are local revisions and are not server revisions. The RPC contract below requires a separate `expectedServerRevision` for updates/deletes and returns `serverRevision` and `serverCursor`. No existing outbox field is reinterpreted as a server revision. Workspace namespace `supabase:<auth.uid()>`, legacy claim ownership, the initial-upload-required marker, local recovery data, and IndexedDB remain unchanged; S04 has no automatic sync code.

## Database and security model

Migration: `supabase/migrations/20261209000000_s04_private_workspace_sync.sql`.

- `pjok_workspaces`: one row per `auth.users.id`, schema version 8, initial-upload gate, and per-workspace server cursor.
- `pjok_records`: current JSONB record plus server revision and tombstone state. Business IDs are text; local storage revision, local auth state, and device caches are not columns.
- `pjok_applied_operations`: committed operation IDs, request identities, and replay results, unique per workspace.
- `pjok_change_feed`: append-only snapshots, one row per server cursor, including deletion tombstones for incremental pull.

All four tables have RLS enabled and forced. Select policies require the authenticated UID to own the workspace. Client roles receive read-only `SELECT`; direct `INSERT`, `UPDATE`, and `DELETE` are revoked. Writes are only through the authenticated RPCs. The RPCs resolve ownership from `auth.uid()` and take no owner or workspace selector from the caller. Security-definer functions use a fixed `search_path` and fully qualified application objects; helper functions are not executable by client roles. There is no service-role key or Storage bucket in this design.

## RPC contract

All calls require an authenticated Supabase session. Callers must invoke `pjok_initialize_workspace()` or `pjok_workspace_status()` after login; the server derives the only accessible workspace from `auth.uid()`.

| RPC | Input | Result / behavior |
| --- | --- | --- |
| `pjok_initialize_workspace()` | None | Creates the caller's private workspace if absent; returns its ID, V8 schema version, cursor, and `initialUploadRequired`. |
| `pjok_workspace_status()` | None | Returns `exists`, workspace ID, cursor, record count, and upload status; does not create a workspace. |
| `pjok_upload_initial(p_operation_id, p_snapshot)` | A unique operation ID and sanitized V8 snapshot containing all 18 collection arrays plus `activeAcademicYearId` and `activeSemesterId`. | One atomic, explicit bootstrap. A workspace with any prior cursor, record, or completed upload returns `initial_upload_not_empty`; an exact retry is idempotent. |
| `pjok_push_mutation_group(p_mutation_group_id, p_mutations)` | Non-empty JSON array. Each entry has `operationId`, `collectionName`, `recordId`, `operation` (`create`, `update`, `delete`), `expectedServerRevision` (null for create; positive integer for update/delete), and `payload`. | Validates the whole group before writing. A stale/missing/existing identity returns `status: conflict` and current server values; no part of the group is applied. Successful retries with identical operation IDs and requests return the saved result. |
| `pjok_pull_changes(p_after_cursor, p_limit)` | Non-negative cursor and page size 1–500. | Returns ordered immutable feed entries, `nextCursor`, `hasMore`, and the current server cursor. Cursors ahead of the workspace are rejected. |

Business record payloads must be JSON objects whose string `id` equals `recordId`; IDs are never synthesized or rewritten. `academicContext` uses only `activeAcademicYearId` or `activeSemesterId` as its record ID and stores the corresponding string-or-null field. The only supported delete payload is a tombstone (`_tombstone: true`). Server record revisions start at 1 and increment on every update/delete; they are independent of IndexedDB revision numbers.

The S02 outbox does not yet carry server revisions or provide a cloud conflict-resolution flow. A future sync adapter must resolve conflicts explicitly and must never pass `baseRevision` or `localRevision` as `expectedServerRevision`. It must send complete local mutation groups as one RPC and acknowledge outbox entries only after the server confirms the whole group. The S04 database is not itself a sync client.

## Cursor ordering and pagination

Each successful record change updates the workspace cursor row, appends a feed snapshot, and updates the current record in one transaction. The workspace row is updated under a row lock held until commit. Transactions for one workspace therefore allocate and commit cursors in sequence; a rolled-back transaction rolls back its cursor allocation. This avoids treating timestamps or ordinary sequences as commit-order cursors. Feed pages use `server_cursor > p_after_cursor ORDER BY server_cursor`, so later committed changes remain visible on a subsequent page.

The cursor is per workspace, not global. A client must persist the returned `nextCursor` only after it has applied the complete page locally. Feed retention or compaction is intentionally not implemented; deleting feed rows would require a separately designed retention and resnapshot contract.

## Privacy and media boundary

The RPC validator rejects credential/token/auth metadata and known local-only runtime, Gemini cache, backup, and storage fields recursively. It rejects inline student photos and non-HTTPS photo values. `students.photo` is retained only as an empty value or an HTTPS reference without user information, query, or fragment; the database does not upload, fetch, or store image bytes. Existing base64/data-URI photos remain local and must be omitted or mapped to an empty reference by any future sync adapter. Existing HTTPS references can remain in the cloud payload. No data migration changes local photos or references.

Initial upload accepts only schema V8, its 18 collections, and the two academic-context values. UI/navigation state, `_storageRevision`, local auth metadata, access/refresh tokens, credentials, Gemini keys, operational device cache, and recovery snapshots are not cloud fields. These checks are a defensive boundary, not a substitute for the future client's explicit data projection.

## Verification and risks

Synthetic SQL checks are in `supabase/tests/s04_supabase_security.sql`. They cover anonymous access, read isolation for two users with matching business IDs, blocked direct writes/owner forgery, credential-field and inline-photo rejection, initial-upload idempotency and nonempty-workspace conflict, group idempotency/atomicity, stale revision, tombstones, and one-record pull pagination. `supabase/tests/s04_cursor_concurrency.sql` prepares a disposable synthetic workspace and gives the exact two-session concurrent cursor check.

The cursor implementation is serialized by a workspace-row lock. A genuine concurrent two-session check is documented in the SQL test; it cannot be proven from a single SQL session. The current environment has no `psql`, Supabase CLI, Docker, or Node.js executable, so PostgreSQL execution, migration parsing, SQL tests, and application regression tests were not run. No remote project was contacted.

Before any real project use, the owner must review the migration, confirm a verified backup and target project, apply it in a maintenance window, and run tests against a disposable/local Supabase project. There is no production approval in this change. A future sync implementation must additionally handle user consent for legacy initial upload, conflict resolution, outbox acknowledgment/retry, photo projection, account switching, and server-side payload limits before enabling cloud writes.
