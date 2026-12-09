import { APP_SCHEMA_VERSION, COLLECTIONS } from "../data/schema.js";
import { createId } from "../data/models.js";
import { validateStateRecordIdentities } from "../storage/change-detection.js";
import {
  acquireWorkspaceSyncLease,
  acknowledgeSyncMutationGroup,
  applyRemoteMutationGroup,
  completeInitialSyncDownload,
  completeInitialSyncUpload,
  getOutboxEntries,
  getWorkspaceState,
  getWorkspaceSyncMetadata,
  prepareInitialSync,
  prepareInitialSyncDownload,
  recordSyncConflict,
  recordSyncStatus,
  recordSyncWorkspaceId,
  releaseWorkspaceSyncLease,
  resolveInitialSyncUsingCloud,
  resolvePullSyncConflict,
  resolvePushSyncConflict,
  renewWorkspaceSyncLease
} from "../storage/indexed-db-storage.js";

const PAGE_SIZE = 100;
const LEASE_MS = 5 * 60 * 1000;
const LEASE_RENEW_MS = 30 * 1000;
const SENSITIVE_KEY = /(password|passwd|token|credential|apikey|publishablekey|authmetadata|authcredential|authstate|authstatus|authprovider|authflow|authuid|authpermit|offline(access|permit)|grantid|verifiedat|userid|storagekey|supabase(auth|session|config|url|key)|devicecache|deviceoperationalcache|geminiapikey|geminimodel(catalog|prefs|compat)|geminiratecooldown|safetysnapshot|backupmetadata|storagerevision|storagestatus|storagereadonly|storageerror|owner(id|uid|userid)|workspaceid|serverrevision|servercursor|serverchangeseq|lastchangecursor)/;

function isBusinessData(state) {
  return Boolean(state.activeAcademicYearId || state.activeSemesterId ||
    Object.values(COLLECTIONS).some((name) => state[name].length > 0));
}

function safeCloudRecord(collectionName, record) {
  const copy = JSON.parse(JSON.stringify(record));
  const inspect = (value) => {
    if (Array.isArray(value)) {
      value.forEach(inspect);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (SENSITIVE_KEY.test(normalized)) throw new Error("Payload memuat metadata lokal atau kredensial.");
        inspect(child);
      }
    }
  };
  inspect(copy);
  if (collectionName === "students" && Object.hasOwn(copy, "photo")) {
    const photo = copy.photo;
    copy.photo = typeof photo === "string" &&
      /^https:\/\/[^/?#\s]+(?:\/[^?#\s]*)?$/.test(photo) && !photo.includes("@")
      ? photo
      : "";
  }
  return copy;
}

export function projectV8Snapshot(state) {
  if (!state || state.schemaVersion !== APP_SCHEMA_VERSION ||
      Object.values(COLLECTIONS).some((name) => !Array.isArray(state[name]))) {
    throw new Error("Snapshot lokal bukan state V8 lengkap.");
  }
  const identity = validateStateRecordIdentities(state, "sync");
  if (!identity.valid) throw new Error(identity.issues[0].message);
  return {
    schemaVersion: APP_SCHEMA_VERSION,
    activeAcademicYearId: state.activeAcademicYearId ?? null,
    activeSemesterId: state.activeSemesterId ?? null,
    ...Object.fromEntries(Object.values(COLLECTIONS).map((name) => [
      name, state[name].map((record) => safeCloudRecord(name, record))
    ]))
  };
}

function safeErrorCode(error) {
  const code = error?.code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,24}$/.test(code) ? code : "SYNC_FAILED";
}

export function createCloudSync({
  client,
  workspaceId,
  signal,
  isActive = () => true,
  online = () => globalThis.navigator?.onLine !== false,
  onStatus = () => {},
  onRemoteState = () => {},
  initialStatus = {},
  now = Date.now
}) {
  if (!client || typeof client.rpc !== "function") throw new Error("Klien Supabase RPC tidak tersedia.");
  let running = null;
  let debounceTimer = null;
  let retryTimer = null;
  let retryAttempt = 0;
  let leaseTimer = null;
  let leaseLost = false;
  let rerunRequested = false;
  const leaseToken = createId("sync-lock");
  let lastStatus = {
    status: "pending",
    pendingCount: 0,
    lastSyncedAt: null,
    ...initialStatus
  };

  function publish(status, metadata = {}) {
    lastStatus = {
      status,
      pendingCount: Number.isSafeInteger(metadata.pendingCount) ? metadata.pendingCount : lastStatus.pendingCount,
      lastSyncedAt: metadata.lastSyncedAt ?? lastStatus.lastSyncedAt,
      conflictCount: Array.isArray(metadata.conflicts) ? metadata.conflicts.length : lastStatus.conflictCount ?? 0,
      conflicts: Array.isArray(metadata.conflicts) ? metadata.conflicts : lastStatus.conflicts ?? [],
      lastErrorCode: metadata.lastErrorCode ?? null
    };
    onStatus({ ...lastStatus });
    return lastStatus;
  }

  function scheduleRetry() {
    if (!isActive()) return;
    retryAttempt = Math.min(retryAttempt + 1, 8);
    const delay = Math.min(1000 * (2 ** (retryAttempt - 1)), 5 * 60 * 1000);
    if (retryTimer !== null) globalThis.clearTimeout(retryTimer);
    retryTimer = globalThis.setTimeout(() => {
      retryTimer = null;
      void sync();
    }, delay);
  }

  function assertActive() {
    if (signal?.aborted || !isActive() || leaseLost) throw new Error("Workspace tidak lagi aktif.");
  }

  async function rpc(name, params) {
    assertActive();
    const request = client.rpc(name, params);
    const { data, error } = await (signal && typeof request?.abortSignal === "function"
      ? request.abortSignal(signal)
      : request);
    assertActive();
    if (error) {
      const failure = new Error("Permintaan sinkronisasi gagal.");
      failure.code = safeErrorCode(error);
      throw failure;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error(`Respons ${name} tidak sesuai kontrak S04.`);
    }
    return data;
  }

  async function uploadInitial(remoteWorkspaceId) {
    const prepared = await prepareInitialSync(workspaceId, createId("initial-upload"), remoteWorkspaceId);
    assertActive();
    const snapshot = projectV8Snapshot(prepared.snapshot.state);
    const response = await rpc("pjok_upload_initial", {
      p_operation_id: prepared.sync.initialUpload.operationId,
      p_snapshot: snapshot
    });
    if (response.status === "conflict") {
      const saved = await recordSyncConflict(workspaceId, {
        id: "initial-workspace-conflict",
        kind: "initial",
        remoteWorkspaceId,
        serverVersion: { code: response.code ?? "INITIAL_UPLOAD_CONFLICT" }
      });
      await recordSyncStatus(workspaceId, "initial-conflict", "INITIAL_UPLOAD_CONFLICT");
      publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
      return false;
    }
    const metadata = await completeInitialSyncUpload(
      workspaceId, prepared.sync.initialUpload.operationId, response
    );
    publish("syncing", metadata);
    return true;
  }

  async function pullChanges(remoteServerCursor) {
    let sync = await getWorkspaceSyncMetadata(workspaceId);
    if (!sync?.baselineReady || !Number.isSafeInteger(sync.serverCursor)) {
      throw new Error("Baseline sinkronisasi belum siap.");
    }
    let after = sync.serverCursor;
    let buffered = [];
    let groupId = null;
    let expectedSize = 0;
    let receivedIndexes = new Set();
    while (true) {
      const page = await rpc("pjok_pull_changes", { p_after_cursor: after, p_limit: PAGE_SIZE });
      if (!Array.isArray(page.changes) || !Number.isSafeInteger(page.nextCursor) ||
          !Number.isSafeInteger(page.serverCursor) || typeof page.hasMore !== "boolean" ||
          page.nextCursor < after || page.nextCursor > page.serverCursor || page.serverCursor < after ||
          (page.hasMore && page.nextCursor >= page.serverCursor) ||
          (!page.hasMore && page.nextCursor !== page.serverCursor)) {
        throw new Error("Halaman pull tidak sesuai kontrak S04.");
      }
      if (!page.changes.length) {
        if (page.hasMore || page.nextCursor !== after) throw new Error("Cursor pull tidak bergerak.");
        break;
      }
      let priorCursor = after;
      for (const change of page.changes) {
        if (typeof change.collectionName !== "string" ||
            (change.collectionName !== "academicContext" &&
             !Object.values(COLLECTIONS).includes(change.collectionName)) ||
            typeof change.recordId !== "string" || !change.payload ||
            typeof change.payload !== "object" || Array.isArray(change.payload)) {
          throw new Error("Perubahan pull tidak sesuai skema V8.");
        }
        change.payload = safeCloudRecord(change.collectionName, change.payload);
        if (!Number.isSafeInteger(change.serverCursor) || change.serverCursor !== priorCursor + 1 ||
            typeof change.mutationGroupId !== "string" || !Number.isSafeInteger(change.mutationIndex) ||
            !Number.isSafeInteger(change.mutationSize) || change.mutationIndex < 1 ||
            change.mutationIndex > change.mutationSize) {
          throw new Error("Perubahan pull tidak sesuai kontrak S04.");
        }
        priorCursor = change.serverCursor;
        if (groupId !== change.mutationGroupId) {
          if (buffered.length) throw new Error("Grup mutasi cloud terpotong atau tidak berurutan.");
          groupId = change.mutationGroupId;
          expectedSize = change.mutationSize;
          receivedIndexes = new Set();
        }
        if (change.mutationSize !== expectedSize || receivedIndexes.has(change.mutationIndex)) {
          throw new Error("Batas grup mutasi cloud tidak konsisten.");
        }
        receivedIndexes.add(change.mutationIndex);
        buffered.push(change);
        if (receivedIndexes.size === expectedSize) {
          buffered.sort((left, right) => left.mutationIndex - right.mutationIndex);
          if (buffered.some((entry, index) => entry.mutationIndex !== index + 1)) {
            throw new Error("Grup mutasi cloud tidak lengkap.");
          }
          const current = await getWorkspaceSyncMetadata(workspaceId);
          const applied = await applyRemoteMutationGroup(workspaceId, buffered, current.serverCursor);
          assertActive();
          if (applied.conflict) {
            publish("conflict", applied.sync);
            return false;
          }
          onRemoteState(applied.state, applied.pendingCount);
          publish("syncing", applied.sync);
          buffered = [];
          groupId = null;
          expectedSize = 0;
          receivedIndexes = new Set();
        }
      }
      if (page.nextCursor !== priorCursor) throw new Error("Cursor akhir halaman pull tidak cocok dengan barisnya.");
      after = page.nextCursor;
      if (!page.hasMore) {
        if (buffered.length) throw new Error("Pull berakhir di tengah grup mutasi.");
        break;
      }
    }
    sync = await getWorkspaceSyncMetadata(workspaceId);
    if (sync.serverCursor < remoteServerCursor) throw new Error("Cursor lokal belum mencapai batas server.");
    return true;
  }

  async function pushPending() {
    const processedGroups = new Set();
    while (true) {
      const entries = await getOutboxEntries(workspaceId);
      const groups = new Map();
      for (const entry of entries) {
        if (!entry.mutationGroupId) throw new Error("Operasi outbox tidak memiliki grup mutasi.");
        const group = groups.get(entry.mutationGroupId) ?? [];
        group.push(entry);
        groups.set(entry.mutationGroupId, group);
      }
      const ordered = [...groups.entries()].sort((left, right) =>
        Math.min(...left[1].map((entry) => entry.localRevision)) -
        Math.min(...right[1].map((entry) => entry.localRevision)));
      const next = ordered.find(([groupId]) => !processedGroups.has(groupId));
      if (!next) return true;
      const [mutationGroupId, group] = next;
      processedGroups.add(mutationGroupId);
      group.sort((left, right) =>
        Number(left.operationId.slice(mutationGroupId.length + 1)) -
        Number(right.operationId.slice(mutationGroupId.length + 1)));
      if (group.some((entry, index) =>
        !entry.operationId.startsWith(`${mutationGroupId}:`) ||
        Number(entry.operationId.slice(mutationGroupId.length + 1)) !== index
      )) {
        throw new Error("Urutan grup outbox tidak lengkap atau tidak valid.");
      }
      const metadata = await getWorkspaceSyncMetadata(workspaceId);
      const missingRevisions = group.filter((entry) => entry.operation !== "create" &&
        (!metadata.serverRevisions?.[`${entry.collectionName}\u0000${entry.recordId}`] ||
         !Number.isSafeInteger(metadata.serverRevisions[`${entry.collectionName}\u0000${entry.recordId}`].revision)));
      if (missingRevisions.length) {
        const saved = await recordSyncConflict(workspaceId, {
          id: mutationGroupId,
          kind: "push",
          operationIds: group.map((entry) => entry.operationId),
          serverVersion: missingRevisions.map((entry) => ({
            collectionName: entry.collectionName,
            recordId: entry.recordId,
            currentServerRevision: null,
            currentPayload: null,
            deleted: false
          }))
        });
        publish("conflict", saved);
        return false;
      }
      const mutations = group.map((entry) => {
        const server = metadata.serverRevisions?.[`${entry.collectionName}\u0000${entry.recordId}`];
        let operation = entry.operation;
        let expectedServerRevision = null;
        if (operation === "restore") {
          if (!server || !Number.isSafeInteger(server.revision)) {
            throw new Error("Restore lokal memerlukan revisi server yang tepat.");
          }
          expectedServerRevision = server.revision;
        } else if (operation !== "create") {
          expectedServerRevision = server.revision;
        }
        if (operation === "delete" && entry.payload?._tombstone !== true) {
          throw new Error("Penghapusan lokal tidak memiliki tombstone S04.");
        }
        return {
          operationId: entry.operationId,
          collectionName: entry.collectionName,
          recordId: entry.recordId,
          operation,
          expectedServerRevision,
          payload: entry.operation === "delete"
            ? { id: entry.recordId, _tombstone: true }
            : safeCloudRecord(entry.collectionName, entry.payload)
        };
      });
      const response = await rpc("pjok_push_mutation_group", {
        p_mutation_group_id: mutationGroupId,
        p_mutations: mutations
      });
      if (response.status === "conflict") {
        const serverConflicts = (response.conflicts ?? []).map((conflict) => ({
          ...conflict,
          currentPayload: conflict.currentPayload
            ? safeCloudRecord(conflict.collectionName, conflict.currentPayload)
            : null
        }));
        const saved = await recordSyncConflict(workspaceId, {
          id: mutationGroupId,
          kind: "push",
          operationIds: group.map((entry) => entry.operationId),
          serverVersion: serverConflicts
        });
        publish("conflict", saved);
        return false;
      }
      const saved = await acknowledgeSyncMutationGroup(workspaceId, mutationGroupId, response);
      assertActive();
      publish("syncing", { ...saved, pendingCount: (await getOutboxEntries(workspaceId)).length });
    }
  }

  async function syncUnderLease({ allowInitialUpload = false } = {}) {
    if (!isActive() || signal?.aborted) return lastStatus;
    if (!online()) {
      const saved = await recordSyncStatus(workspaceId, "offline");
      publish("offline", saved);
      return lastStatus;
    }
    leaseLost = false;
    const acquired = await acquireWorkspaceSyncLease(workspaceId, leaseToken, now() + LEASE_MS);
    if (!acquired) {
      const saved = await getWorkspaceSyncMetadata(workspaceId);
      publish("pending", saved ?? {});
      scheduleRetry();
      return lastStatus;
    }
    leaseTimer = globalThis.setInterval(() => {
      void renewWorkspaceSyncLease(workspaceId, leaseToken, now() + LEASE_MS).then((renewed) => {
        if (!renewed) leaseLost = true;
      }).catch(() => { leaseLost = true; });
    }, LEASE_RENEW_MS);
    try {
      publish("syncing");
      const initialized = await rpc("pjok_initialize_workspace", {});
      if (initialized.schemaVersion !== APP_SCHEMA_VERSION ||
          typeof initialized.workspaceId !== "string" || !Number.isSafeInteger(initialized.serverCursor) ||
          typeof initialized.initialUploadRequired !== "boolean") {
        throw new Error("Respons inisialisasi workspace tidak sesuai kontrak S04.");
      }
      await recordSyncWorkspaceId(workspaceId, initialized.workspaceId);
      assertActive();
      const cloud = await rpc("pjok_workspace_status", {});
      if (cloud.exists !== true || cloud.workspaceId !== initialized.workspaceId ||
          cloud.schemaVersion !== APP_SCHEMA_VERSION || !Number.isSafeInteger(cloud.serverCursor) ||
          !Number.isSafeInteger(cloud.recordCount) || cloud.recordCount < 0 ||
          typeof cloud.initialUploadRequired !== "boolean" ||
          (cloud.initialUploadRequired && (cloud.recordCount !== 0 || cloud.serverCursor !== 0)) ||
          (!cloud.initialUploadRequired && cloud.recordCount === 0)) {
        throw new Error("Status workspace tidak sesuai kontrak S04.");
      }
      let metadata = await getWorkspaceSyncMetadata(workspaceId);
      const local = await getWorkspaceState(workspaceId);
      if (!local) throw new Error("Workspace IndexedDB tidak ditemukan.");
      if (metadata?.conflicts?.length) {
        const status = metadata.conflicts.some((conflict) => conflict.kind === "initial")
          ? "initial-conflict"
          : "conflict";
        publish(status, metadata);
        return lastStatus;
      }
      if (!metadata?.baselineReady) {
        if (metadata?.initialUpload?.operationId && !metadata.initialUpload.completed) {
          const uploaded = await uploadInitial(initialized.workspaceId);
          if (!uploaded) return lastStatus;
          metadata = await getWorkspaceSyncMetadata(workspaceId);
        }
      }
      if (!metadata?.baselineReady) {
        const localHasData = isBusinessData(local);
        if (localHasData && cloud.recordCount > 0) {
          const saved = await recordSyncConflict(workspaceId, {
            id: "initial-workspace-conflict",
            kind: "initial",
            remoteWorkspaceId: initialized.workspaceId,
            serverVersion: {
              recordCount: cloud.recordCount,
              serverCursor: cloud.serverCursor
            }
          });
          await recordSyncStatus(workspaceId, "initial-conflict", "BOTH_WORKSPACES_POPULATED");
          publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
          return lastStatus;
        }
        if (localHasData && cloud.recordCount === 0) {
          if (allowInitialUpload) {
            const uploaded = await uploadInitial(initialized.workspaceId);
            if (!uploaded) return lastStatus;
            metadata = await getWorkspaceSyncMetadata(workspaceId);
          } else {
          const saved = await recordSyncStatus(workspaceId, "initial-consent-required");
          publish("initial-consent-required", saved);
          return lastStatus;
          }
        }
        if (!localHasData && cloud.recordCount > 0) {
          if ((await getOutboxEntries(workspaceId)).length) {
            const saved = await recordSyncConflict(workspaceId, {
              id: "initial-pending-local-operations",
              kind: "initial",
              remoteWorkspaceId: initialized.workspaceId,
              serverVersion: { recordCount: cloud.recordCount, serverCursor: cloud.serverCursor }
            });
            await recordSyncStatus(workspaceId, "initial-conflict", "INITIAL_OUTBOX_CONFLICT");
            publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
            return lastStatus;
          }
          await prepareInitialSyncDownload(workspaceId, initialized.workspaceId);
          metadata = await getWorkspaceSyncMetadata(workspaceId);
        } else if (!localHasData && cloud.recordCount === 0) {
          const uploaded = await uploadInitial(initialized.workspaceId);
          if (!uploaded) return lastStatus;
          metadata = await getWorkspaceSyncMetadata(workspaceId);
        }
      }
      if (metadata?.baselineReady) {
        await recordSyncStatus(workspaceId, "syncing");
        const downloadPending = metadata.initialSyncMode === "download" && !metadata.downloadCompleted;
        if (!downloadPending && !await pushPending()) return lastStatus;
        const currentStatus = await rpc("pjok_workspace_status", {});
        metadata = await getWorkspaceSyncMetadata(workspaceId);
        if (metadata.serverCursor < currentStatus.serverCursor &&
            !await pullChanges(currentStatus.serverCursor)) return lastStatus;
        if (downloadPending) {
          await completeInitialSyncDownload(workspaceId);
          if (!await pushPending()) return lastStatus;
        }
        const finalMetadata = await recordSyncStatus(workspaceId, "synced");
        const pendingCount = (await getOutboxEntries(workspaceId)).length;
        retryAttempt = 0;
        publish("synced", { ...finalMetadata, pendingCount });
        return lastStatus;
      }
      return lastStatus;
    } catch (error) {
      if (!isActive() || signal?.aborted) return lastStatus;
      const errorCode = safeErrorCode(error);
      const saved = await recordSyncStatus(workspaceId, online() ? "failed" : "offline", errorCode);
      publish(online() ? "failed" : "offline", saved);
      if (online()) scheduleRetry();
      return lastStatus;
    } finally {
      if (leaseTimer !== null) globalThis.clearInterval(leaseTimer);
      leaseTimer = null;
      await releaseWorkspaceSyncLease(workspaceId, leaseToken);
    }
  }

  function finishRunning() {
    running = null;
    if (rerunRequested && isActive()) {
      rerunRequested = false;
      schedule(0);
    }
  }

  function startSync(options) {
    running = syncUnderLease(options).finally(finishRunning);
    return running;
  }

  function sync() {
    if (!isActive()) return Promise.resolve(lastStatus);
    if (running) {
      rerunRequested = true;
      return running;
    }
    return startSync();
  }

  function schedule(delay = 600) {
    if (debounceTimer !== null) globalThis.clearTimeout(debounceTimer);
    if (retryTimer !== null) globalThis.clearTimeout(retryTimer);
    debounceTimer = globalThis.setTimeout(() => {
      debounceTimer = null;
      retryTimer = null;
      void sync();
    }, delay);
  }

  async function consentInitialUpload() {
    if (!isActive() || !online()) return lastStatus;
    if (running) await running;
    if (!isActive() || signal?.aborted) return lastStatus;
    return startSync({ allowInitialUpload: true });
  }

  async function resolveConflict(conflictId, choice) {
    if (!isActive()) throw new Error("Workspace tidak lagi aktif.");
    if (running) await running;
    assertActive();
    const metadata = await getWorkspaceSyncMetadata(workspaceId);
    const conflict = metadata?.conflicts?.find((item) => item.id === conflictId);
    if (!conflict) throw new Error("Konflik sinkronisasi tidak ditemukan.");
    const result = conflict.kind === "push"
      ? await resolvePushSyncConflict(workspaceId, conflictId, choice)
      : conflict.kind === "pull"
        ? await resolvePullSyncConflict(workspaceId, conflictId, choice)
        : null;
    if (!result) throw new Error("Jenis konflik ini memerlukan pemulihan workspace awal.");
    if (result.state) onRemoteState(result.state, result.pendingCount);
    publish(result.sync.status, result.sync);
    if (result.sync.conflicts?.length) return lastStatus;
    return sync();
  }

  async function resolveInitialConflictUsingCloud(conflictId) {
    if (!isActive() || !online()) throw new Error("Pemulihan dari cloud memerlukan koneksi internet.");
    if (running) await running;
    assertActive();
    const result = await resolveInitialSyncUsingCloud(workspaceId, conflictId);
    onRemoteState(result.state, result.pendingCount);
    publish("pending", result.sync);
    return sync();
  }

  return {
    sync,
    schedule,
    consentInitialUpload,
    resolveConflict,
    resolveInitialConflictUsingCloud,
    getStatus: () => ({ ...lastStatus }),
    dispose() {
      if (debounceTimer !== null) globalThis.clearTimeout(debounceTimer);
      if (leaseTimer !== null) globalThis.clearInterval(leaseTimer);
      if (retryTimer !== null) globalThis.clearTimeout(retryTimer);
      debounceTimer = null;
      leaseTimer = null;
      retryTimer = null;
    }
  };
}
