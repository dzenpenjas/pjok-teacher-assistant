import { APP_SCHEMA_VERSION, COLLECTIONS } from "../data/schema.js";
import { createId } from "../data/models.js";
import { validateStateRecordIdentities } from "../storage/change-detection.js";
import {
  acquireWorkspaceSyncLease,
  acknowledgeSyncMutationGroup,
  applyRemoteMutationGroup,
  completeInitialSyncDownload,
  completeInitialSyncUpload,
  finalizeWorkspaceSync,
  getOutboxEntries,
  getPendingSyncMutationRequest,
  getSyncConflictRecovery,
  getWorkspaceState,
  getWorkspaceSyncMetadata,
  prepareInitialSync,
  prepareInitialSyncDownload,
  persistSyncMutationRequest,
  recordSyncConflict,
  recordSyncStatus,
  recordSyncWorkspaceId,
  refreshSyncConflictReview,
  releaseWorkspaceSyncLease,
  resolveInitialSyncUsingCloud,
  resolvePullSyncConflict,
  resolvePushSyncConflict,
  renewWorkspaceSyncLease
} from "../storage/indexed-db-storage.js";

const PAGE_SIZE = 100;
const LEASE_MS = 5 * 60 * 1000;
const LEASE_RENEW_MS = 30 * 1000;
const MAX_AUTO_RETRIES = 8;
const SENSITIVE_KEY = /(password|passwd|token|credential|apikey|publishablekey|authmetadata|authcredential|authstate|authstatus|authprovider|authflow|authuid|authpermit|offline(access|permit)|grantid|verifiedat|userid|storagekey|supabase(auth|session|config|url|key)|devicecache|deviceoperationalcache|geminiapikey|geminimodel(catalog|prefs|compat)|geminiratecooldown|safetysnapshot|backupmetadata|storagerevision|storagestatus|storagereadonly|storageerror|owner(id|uid|userid)|workspaceid|serverrevision|servercursor|serverchangeseq|lastchangecursor)/;
const TRANSIENT_ERROR_CODES = new Set(["NETWORK_ERROR", "FETCH_ERROR", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"]);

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

function isTransientFailure(error) {
  const status = Number(error?.status);
  const code = safeErrorCode(error);
  return error?.transient === true || status === 0 || status === 429 || status >= 500 ||
    TRANSIENT_ERROR_CODES.has(code) ||
    (error?.name === "TypeError" && /(fetch|network|connection|response lost|timed out)/i.test(error.message ?? ""));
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
  const storageLease = (token) => ({ token, signal });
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
      lastErrorCode: metadata.lastErrorCode ?? null,
      retryable: typeof metadata.retryable === "boolean" ? metadata.retryable : lastStatus.retryable ?? false
    };
    onStatus({ ...lastStatus });
    return lastStatus;
  }

  function scheduleRetry() {
    if (!isActive() || retryAttempt >= MAX_AUTO_RETRIES) return;
    retryAttempt++;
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

  function startLeaseRenewal() {
    leaseTimer = globalThis.setInterval(() => {
      void renewWorkspaceSyncLease(workspaceId, leaseToken, now() + LEASE_MS).then((renewed) => {
        if (!renewed) leaseLost = true;
      }).catch(() => { leaseLost = true; });
    }, LEASE_RENEW_MS);
  }

  async function withWorkspaceLease(operation) {
    leaseLost = false;
    const acquired = await acquireWorkspaceSyncLease(workspaceId, leaseToken, now() + LEASE_MS);
    if (!acquired) throw new Error("Sinkronisasi workspace sedang berjalan di tab lain.");
    startLeaseRenewal();
    try {
      assertActive();
      return await operation(leaseToken);
    } finally {
      if (leaseTimer !== null) globalThis.clearInterval(leaseTimer);
      leaseTimer = null;
      await releaseWorkspaceSyncLease(workspaceId, leaseToken);
    }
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
      failure.status = error.status;
      failure.transient = isTransientFailure(error);
      throw failure;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error(`Respons ${name} tidak sesuai kontrak S04.`);
    }
    return data;
  }

  async function getWorkspaceStatus(remoteWorkspaceId) {
    const cloud = await rpc("pjok_workspace_status", {});
    if (cloud.exists !== true || cloud.workspaceId !== remoteWorkspaceId ||
        cloud.schemaVersion !== APP_SCHEMA_VERSION || !Number.isSafeInteger(cloud.serverCursor) ||
        !Number.isSafeInteger(cloud.recordCount) || cloud.recordCount < 0 ||
        typeof cloud.initialUploadRequired !== "boolean" ||
        (cloud.initialUploadRequired && (cloud.recordCount !== 0 || cloud.serverCursor !== 0)) ||
        (!cloud.initialUploadRequired && cloud.recordCount === 0)) {
      throw new Error("Status workspace tidak sesuai kontrak S04.");
    }
    return cloud;
  }

  async function uploadInitial(remoteWorkspaceId, { requireEmpty = false } = {}) {
    const sync = await getWorkspaceSyncMetadata(workspaceId);
    if (!sync?.initialUpload?.operationId) {
      const cloud = await getWorkspaceStatus(remoteWorkspaceId);
      if (!cloud.initialUploadRequired || cloud.recordCount !== 0 || cloud.serverCursor !== 0) {
        const saved = await recordSyncConflict(workspaceId, {
          id: "initial-workspace-conflict",
          kind: "initial",
          remoteWorkspaceId,
          serverCursorAtDetection: cloud.serverCursor,
          serverVersion: { recordCount: cloud.recordCount, serverCursor: cloud.serverCursor }
        }, storageLease(leaseToken));
        await recordSyncStatus(workspaceId, "initial-conflict", "INITIAL_UPLOAD_NOT_EMPTY", storageLease(leaseToken));
        publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
        return false;
      }
    }
    let prepared;
    try {
      prepared = await prepareInitialSync(
        workspaceId,
        createId("initial-upload"),
        remoteWorkspaceId,
        storageLease(leaseToken),
        { requireEmpty }
      );
    } catch (error) {
      if (error?.code !== "INITIAL_UPLOAD_CONSENT_REQUIRED") throw error;
      const saved = await recordSyncStatus(
        workspaceId, "initial-consent-required", null, storageLease(leaseToken), false
      );
      publish("initial-consent-required", saved);
      return false;
    }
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
        serverCursorAtDetection: (await getWorkspaceStatus(remoteWorkspaceId)).serverCursor,
        serverVersion: { code: response.code ?? "INITIAL_UPLOAD_CONFLICT" }
      }, storageLease(leaseToken));
      await recordSyncStatus(workspaceId, "initial-conflict", "INITIAL_UPLOAD_CONFLICT", storageLease(leaseToken));
      publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
      return false;
    }
    const metadata = await completeInitialSyncUpload(
      workspaceId, prepared.sync.initialUpload.operationId, response, storageLease(leaseToken)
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
            typeof change.mutationGroupId !== "string" || !Number.isSafeInteger(change.serverRevision) ||
            change.serverRevision < 1 || !Number.isSafeInteger(change.mutationIndex) ||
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
          const applied = await applyRemoteMutationGroup(
            workspaceId, buffered, current.serverCursor, storageLease(leaseToken), remoteServerCursor
          );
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

  async function readChangesAfter(cursor) {
    let after = cursor;
    const changes = [];
    let currentGroup = [];
    let groupId = null;
    let expectedSize = 0;
    let receivedIndexes = new Set();
    let serverCursor = cursor;
    for (let pageNumber = 0; pageNumber < 1000; pageNumber++) {
      const page = await rpc("pjok_pull_changes", { p_after_cursor: after, p_limit: PAGE_SIZE });
      if (!Array.isArray(page.changes) || !Number.isSafeInteger(page.nextCursor) ||
          !Number.isSafeInteger(page.serverCursor) || typeof page.hasMore !== "boolean" ||
          page.nextCursor < after || page.nextCursor > page.serverCursor || page.serverCursor < after ||
          (page.hasMore && page.nextCursor >= page.serverCursor) ||
          (!page.hasMore && page.nextCursor !== page.serverCursor)) {
        throw new Error("Halaman pull tidak sesuai kontrak S04.");
      }
      if (!page.changes.length) {
        if (page.hasMore || page.nextCursor !== after || currentGroup.length) {
          throw new Error("Cursor pull tidak bergerak atau grup mutasi terpotong.");
        }
        serverCursor = page.serverCursor;
        return { changes, serverCursor };
      }
      let priorCursor = after;
      for (const rawChange of page.changes) {
        if (typeof rawChange.collectionName !== "string" ||
            (rawChange.collectionName !== "academicContext" &&
             !Object.values(COLLECTIONS).includes(rawChange.collectionName)) ||
            typeof rawChange.recordId !== "string" || !rawChange.payload ||
            typeof rawChange.payload !== "object" || Array.isArray(rawChange.payload)) {
          throw new Error("Perubahan pull tidak sesuai skema V8.");
        }
        const change = {
          ...rawChange,
          payload: safeCloudRecord(rawChange.collectionName, rawChange.payload)
        };
        if (!Number.isSafeInteger(change.serverCursor) || change.serverCursor !== priorCursor + 1 ||
            typeof change.mutationGroupId !== "string" || !Number.isSafeInteger(change.serverRevision) ||
            change.serverRevision < 1 || !Number.isSafeInteger(change.mutationIndex) ||
            !Number.isSafeInteger(change.mutationSize) || change.mutationIndex < 1 ||
            change.mutationIndex > change.mutationSize) {
          throw new Error("Perubahan pull tidak sesuai kontrak S04.");
        }
        priorCursor = change.serverCursor;
        if (groupId !== change.mutationGroupId) {
          if (currentGroup.length) throw new Error("Grup mutasi cloud terpotong atau tidak berurutan.");
          groupId = change.mutationGroupId;
          expectedSize = change.mutationSize;
          receivedIndexes = new Set();
        }
        if (change.mutationSize !== expectedSize || receivedIndexes.has(change.mutationIndex)) {
          throw new Error("Batas grup mutasi cloud tidak konsisten.");
        }
        receivedIndexes.add(change.mutationIndex);
        currentGroup.push(change);
        if (receivedIndexes.size === expectedSize) {
          currentGroup.sort((left, right) => left.mutationIndex - right.mutationIndex);
          if (currentGroup.some((entry, index) => entry.mutationIndex !== index + 1)) {
            throw new Error("Grup mutasi cloud tidak lengkap.");
          }
          changes.push(...currentGroup);
          currentGroup = [];
          groupId = null;
          expectedSize = 0;
          receivedIndexes = new Set();
        }
      }
      if (page.nextCursor !== priorCursor) throw new Error("Cursor akhir halaman pull tidak cocok dengan barisnya.");
      after = page.nextCursor;
      serverCursor = page.serverCursor;
      if (!page.hasMore) {
        if (groupId !== null || currentGroup.length) throw new Error("Pull berakhir di tengah grup mutasi.");
        return { changes, serverCursor };
      }
    }
    throw new Error("Batas halaman pull untuk peninjauan konflik terlampaui.");
  }

  async function refreshConflictReview(conflict, token) {
    const metadata = await getWorkspaceSyncMetadata(workspaceId);
    const recovery = await getSyncConflictRecovery(workspaceId, conflict.id);
    if (!metadata?.remoteWorkspaceId || !Number.isSafeInteger(metadata.serverCursor) || !recovery) {
      throw new Error("Data pemulihan konflik sinkronisasi tidak lengkap.");
    }
    let feed = null;
    let cloud = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      feed = await readChangesAfter(metadata.serverCursor);
      cloud = await getWorkspaceStatus(metadata.remoteWorkspaceId);
      if (feed.serverCursor === cloud.serverCursor) break;
      feed = null;
    }
    if (!feed || !cloud) {
      const error = new Error("Workspace cloud terus berubah; tinjau konflik kembali.");
      error.transient = true;
      throw error;
    }
    if (conflict.kind === "push") {
      if (!Array.isArray(recovery.serverVersion)) {
        throw new Error("Versi server konflik push tidak lengkap.");
      }
      const latestByKey = new Map();
      for (const change of feed.changes) {
        latestByKey.set(`${change.collectionName}\u0000${change.recordId}`, change);
      }
      const serverVersion = recovery.serverVersion.map((version) => {
        const latest = latestByKey.get(`${version.collectionName}\u0000${version.recordId}`);
        return latest
          ? {
              ...version,
              currentServerRevision: latest.serverRevision,
              currentPayload: latest.payload,
              deleted: Boolean(latest.deletedAt)
            }
          : version;
      });
      return refreshSyncConflictReview(workspaceId, conflict.id, {
        serverVersion,
        serverCursorAtDetection: cloud.serverCursor
      }, storageLease(token));
    }
    if (conflict.kind === "pull") {
      const group = [];
      for (const change of feed.changes) {
        if (!group.length && change.mutationGroupId !== conflict.id) {
          throw new Error("Grup konflik pull tidak lagi berada pada cursor lokal.");
        }
        if (change.mutationGroupId !== conflict.id) break;
        group.push(change);
      }
      if (!group.length || group.length !== group[0].mutationSize ||
          group.at(-1).mutationIndex !== group.length) {
        throw new Error("Grup konflik pull yang baru dibaca tidak lengkap.");
      }
      return refreshSyncConflictReview(workspaceId, conflict.id, {
        serverChanges: group,
        serverCursorAtDetection: group.at(-1).serverCursor
      }, storageLease(token));
    }
    throw new Error("Jenis konflik tidak mendukung resolusi langsung.");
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
      let request = await getPendingSyncMutationRequest(workspaceId, mutationGroupId);
      if (!request) {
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
          }, storageLease(leaseToken));
          publish("conflict", saved);
          return false;
        }
        const mutations = group.map((entry) => {
          const server = metadata.serverRevisions?.[`${entry.collectionName}\u0000${entry.recordId}`];
          let expectedServerRevision = null;
          if (entry.operation === "restore") {
            if (!server || !Number.isSafeInteger(server.revision)) {
              throw new Error("Restore lokal memerlukan revisi server yang tepat.");
            }
            expectedServerRevision = server.revision;
          } else if (entry.operation !== "create") {
            expectedServerRevision = server.revision;
          }
          if (entry.operation === "delete" && entry.payload?._tombstone !== true) {
            throw new Error("Penghapusan lokal tidak memiliki tombstone S04.");
          }
          return {
            operationId: entry.operationId,
            collectionName: entry.collectionName,
            recordId: entry.recordId,
            operation: entry.operation,
            expectedServerRevision,
            payload: entry.operation === "delete"
              ? { id: entry.recordId, _tombstone: true }
              : safeCloudRecord(entry.collectionName, entry.payload)
          };
        });
        request = await persistSyncMutationRequest(workspaceId, mutationGroupId, {
          p_mutation_group_id: mutationGroupId,
          p_mutations: mutations
        }, storageLease(leaseToken));
      }
      if (request.p_mutation_group_id !== mutationGroupId || !Array.isArray(request.p_mutations)) {
        throw new Error("Request grup mutasi tersimpan tidak valid.");
      }
      const response = await rpc("pjok_push_mutation_group", request);
      if (response.status === "conflict") {
        const serverConflicts = (response.conflicts ?? []).map((conflict) => ({
          ...conflict,
          currentPayload: conflict.currentPayload
            ? safeCloudRecord(conflict.collectionName, conflict.currentPayload)
            : null
        }));
        const serverStatus = await getWorkspaceStatus((await getWorkspaceSyncMetadata(workspaceId)).remoteWorkspaceId);
        const saved = await recordSyncConflict(workspaceId, {
          id: mutationGroupId,
          kind: "push",
          operationIds: group.map((entry) => entry.operationId),
          serverVersion: serverConflicts,
          serverCursorAtDetection: serverStatus.serverCursor,
          request
        }, storageLease(leaseToken));
        publish("conflict", saved);
        return false;
      }
      const saved = await acknowledgeSyncMutationGroup(
        workspaceId, mutationGroupId, response, storageLease(leaseToken)
      );
      assertActive();
      publish("syncing", { ...saved, pendingCount: (await getOutboxEntries(workspaceId)).length });
    }
  }

  async function syncUnderLease({ allowInitialUpload = false } = {}) {
    if (!isActive() || signal?.aborted) return lastStatus;
    leaseLost = false;
    const acquired = await acquireWorkspaceSyncLease(workspaceId, leaseToken, now() + LEASE_MS);
    if (!acquired) {
      const saved = await getWorkspaceSyncMetadata(workspaceId);
      publish("pending", saved ?? {});
      scheduleRetry();
      return lastStatus;
    }
    startLeaseRenewal();
    try {
      if (!online()) {
        const saved = await recordSyncStatus(workspaceId, "offline", null, storageLease(leaseToken), false);
        publish("offline", {
          ...saved,
          pendingCount: (await getOutboxEntries(workspaceId)).length
        });
        return lastStatus;
      }
      publish("syncing");
      const initialized = await rpc("pjok_initialize_workspace", {});
      if (initialized.schemaVersion !== APP_SCHEMA_VERSION ||
          typeof initialized.workspaceId !== "string" || !Number.isSafeInteger(initialized.serverCursor) ||
          typeof initialized.initialUploadRequired !== "boolean") {
        throw new Error("Respons inisialisasi workspace tidak sesuai kontrak S04.");
      }
      await recordSyncWorkspaceId(workspaceId, initialized.workspaceId, storageLease(leaseToken));
      assertActive();
      const cloud = await getWorkspaceStatus(initialized.workspaceId);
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
            serverCursorAtDetection: cloud.serverCursor,
            serverVersion: {
              recordCount: cloud.recordCount,
              serverCursor: cloud.serverCursor
            }
          }, storageLease(leaseToken));
          await recordSyncStatus(workspaceId, "initial-conflict", "BOTH_WORKSPACES_POPULATED", storageLease(leaseToken));
          publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
          return lastStatus;
        }
        if (localHasData && cloud.recordCount === 0) {
          if (allowInitialUpload) {
            const uploaded = await uploadInitial(initialized.workspaceId);
            if (!uploaded) return lastStatus;
            metadata = await getWorkspaceSyncMetadata(workspaceId);
          } else {
            const saved = await recordSyncStatus(
              workspaceId, "initial-consent-required", null, storageLease(leaseToken), false
            );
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
              serverCursorAtDetection: cloud.serverCursor,
              serverVersion: { recordCount: cloud.recordCount, serverCursor: cloud.serverCursor }
            }, storageLease(leaseToken));
            await recordSyncStatus(workspaceId, "initial-conflict", "INITIAL_OUTBOX_CONFLICT", storageLease(leaseToken));
            publish("initial-conflict", await getWorkspaceSyncMetadata(workspaceId) ?? saved);
            return lastStatus;
          }
          await prepareInitialSyncDownload(workspaceId, initialized.workspaceId, storageLease(leaseToken));
          metadata = await getWorkspaceSyncMetadata(workspaceId);
        } else if (!localHasData && cloud.recordCount === 0) {
          const uploaded = await uploadInitial(initialized.workspaceId, { requireEmpty: true });
          if (!uploaded) return lastStatus;
          metadata = await getWorkspaceSyncMetadata(workspaceId);
        }
      }
      if (metadata?.baselineReady) {
        await recordSyncStatus(workspaceId, "syncing", null, storageLease(leaseToken));
        let downloadPending = metadata.initialSyncMode === "download" && !metadata.downloadCompleted;
        for (let attempt = 0; attempt < 4; attempt++) {
          if (!downloadPending && !await pushPending()) return lastStatus;
          const boundary = await getWorkspaceStatus(initialized.workspaceId);
          metadata = await getWorkspaceSyncMetadata(workspaceId);
          if (metadata.serverCursor < boundary.serverCursor &&
              !await pullChanges(boundary.serverCursor)) return lastStatus;
          if (downloadPending) {
            await completeInitialSyncDownload(workspaceId, storageLease(leaseToken));
            downloadPending = false;
          }
          if (!await pushPending()) return lastStatus;
          const finalBoundary = await getWorkspaceStatus(initialized.workspaceId);
          metadata = await getWorkspaceSyncMetadata(workspaceId);
          const pending = await getOutboxEntries(workspaceId);
          if (metadata.serverCursor === finalBoundary.serverCursor && pending.length === 0 &&
              !(metadata.conflicts ?? []).length) {
            const finalMetadata = await finalizeWorkspaceSync(
              workspaceId, finalBoundary.serverCursor, storageLease(leaseToken)
            );
            retryAttempt = 0;
            publish("synced", { ...finalMetadata, pendingCount: 0 });
            return lastStatus;
          }
        }
        const saved = await recordSyncStatus(workspaceId, "pending", null, storageLease(leaseToken), true);
        publish("pending", { ...saved, pendingCount: (await getOutboxEntries(workspaceId)).length });
        scheduleRetry();
        return lastStatus;
      }
      return lastStatus;
    } catch (error) {
      if (!isActive() || signal?.aborted) return lastStatus;
      if (leaseLost) return lastStatus;
      const errorCode = safeErrorCode(error);
      const retryable = online() && isTransientFailure(error);
      let saved;
      try {
        saved = await recordSyncStatus(
          workspaceId, online() ? "failed" : "offline", errorCode, storageLease(leaseToken), retryable
        );
      } catch (statusError) {
        if (/Kunci sinkronisasi/.test(statusError?.message ?? "")) return lastStatus;
        throw statusError;
      }
      publish(online() ? "failed" : "offline", {
        ...saved,
        pendingCount: (await getOutboxEntries(workspaceId)).length
      });
      if (retryable) scheduleRetry();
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
    if (lastStatus.status === "failed" && lastStatus.retryable === false) return;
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
    const result = await withWorkspaceLease(async (token) => {
      const metadata = await getWorkspaceSyncMetadata(workspaceId);
      const conflict = metadata?.conflicts?.find((item) => item.id === conflictId);
      if (!conflict) throw new Error("Konflik sinkronisasi tidak ditemukan.");
      const review = await refreshConflictReview(conflict, token);
      if (review.needsReview) return review;
      return conflict.kind === "push"
        ? resolvePushSyncConflict(workspaceId, conflictId, choice, storageLease(token))
        : conflict.kind === "pull"
          ? resolvePullSyncConflict(workspaceId, conflictId, choice, storageLease(token))
          : null;
    });
    if (!result) throw new Error("Jenis konflik ini memerlukan pemulihan workspace awal.");
    if (result.needsReview) {
      publish("conflict", result.sync);
      return lastStatus;
    }
    if (result.state) onRemoteState(result.state, result.pendingCount);
    publish(result.sync.status, result.sync);
    if (result.sync.conflicts?.length) return lastStatus;
    return sync();
  }

  async function resolveInitialConflictUsingCloud(conflictId) {
    if (!isActive() || !online()) throw new Error("Pemulihan dari cloud memerlukan koneksi internet.");
    if (running) await running;
    assertActive();
    const result = await withWorkspaceLease((token) =>
      resolveInitialSyncUsingCloud(workspaceId, conflictId, storageLease(token))
    );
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
