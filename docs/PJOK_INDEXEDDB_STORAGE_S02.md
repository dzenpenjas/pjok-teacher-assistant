# PJOK Teacher Assistant — S02 IndexedDB Storage & Persistent Outbox Implementation

## 1. Overview

S02 establishes IndexedDB as the single authoritative storage engine for PJOK Teacher Assistant, replacing LocalStorage as the active write target while retaining LocalStorage as a recovery reserve. It introduces an atomic state and outbox transaction model as the foundation for future Supabase automatic sync (S03+).

## 2. Architecture

- **Database Name**: `pjok_teacher_assistant_db` (Version 1)
- **Object Stores**:
  - `workspaces`: Stores V8 business state per workspace (default namespace: `default-workspace`).
  - `outbox`: Stores pending mutation entries (`operationId`, `mutationGroupId`, `workspaceId`, `collectionName`, `recordId`, `operation`, `payload`, `baseRevision`, `localRevision`, `status`, `recordedAt`).
  - `metadata`: Stores migration flags (`migratedToIndexedDB`) and revision metadata.
  - `recovery`: Stores safety snapshots (`safety_snapshot`).

## 3. Safe Migration

- Migrates existing `pjokTeacherAssistant.state` from LocalStorage idempotently.
- Verifies integrity before committing to IndexedDB.
- Marks migration complete in `metadata` store without deleting LocalStorage (retained as recovery reserve).

## 4. Persistent Outbox

- Utilizes `change-detection.js` to compute structural diffs (`create`, `update`, `delete` with tombstone).
- Commits state updates and outbox entries in a **single atomic IndexedDB transaction**.

## 5. Cross-Platform Compatibility

- Fully compatible with browser IndexedDB, PWA desktop/iOS, Capacitor Android, and headless Node.js test environments (via in-memory fallback adapter).
