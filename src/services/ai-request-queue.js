/**
 * Shared single-flight FIFO request queue and pacing manager for AI generate calls.
 * Browser, PWA, and Capacitor Android safe (zero Node-only dependencies).
 */

export const DEFAULT_AI_QUEUE_PACING_MS = 3000;

function createCancelledQueueError(scopeId = null, message = "Permintaan AI dibatalkan dari antrean.") {
  const error = new Error(message);
  error.code = scopeId && String(scopeId).startsWith("batch:") ? "BATCH_CANCELLED" : "AI_QUEUE_CANCELLED";
  error.isCancelled = true;
  error.stopReason = scopeId && String(scopeId).startsWith("batch:")
    ? "Batch dibatalkan oleh pengguna"
    : "Permintaan AI dibatalkan";
  return error;
}

function waitAbortable(delayMs, signal, cancelState) {
  if (delayMs <= 0) {
    if (signal?.aborted || cancelState?.cancelled) {
      return Promise.reject(createCancelledQueueError(cancelState?.scopeId));
    }
    return Promise.resolve();
  }
  if (signal?.aborted || cancelState?.cancelled) {
    return Promise.reject(createCancelledQueueError(cancelState?.scopeId));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timerId = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      if (cancelState) {
        cancelState.onCancel = null;
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createCancelledQueueError(cancelState?.scopeId));
    };

    if (cancelState) {
      cancelState.onCancel = onAbort;
    }

    timerId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, delayMs);

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export function createAiRequestQueue({ pacingMs = DEFAULT_AI_QUEUE_PACING_MS } = {}) {
  const defaultPacingMs = Math.max(0, Number(pacingMs) || 0);
  const pendingJobs = [];
  let activeJob = null;
  let isDraining = false;
  let hasCompletedAnyRequest = false;
  let lastRequestCompletedAt = 0;

  function getSnapshot() {
    const queueLength = (activeJob ? 1 : 0) + pendingJobs.length;
    return {
      activeCount: activeJob ? 1 : 0,
      pendingCount: pendingJobs.length,
      queueLength,
      defaultPacingMs,
      hasCompletedAnyRequest,
      lastRequestCompletedAt
    };
  }

  function notifyPendingPositions() {
    const total = (activeJob ? 1 : 0) + pendingJobs.length;
    pendingJobs.forEach((job, idx) => {
      if (job.cancelState.cancelled) return;
      if (typeof job.onQueueUpdate === "function") {
        job.onQueueUpdate("QUEUE_WAITING", {
          queueStatus: "QUEUED",
          queuePosition: idx + (activeJob ? 2 : 1),
          queueLength: total,
          pacingMs: job.pacingMs
        });
      }
    });
  }

  async function drain() {
    if (isDraining) return;
    isDraining = true;
    try {
      while (pendingJobs.length > 0) {
        const job = pendingJobs.shift();
        if (!job) continue;

        if (job.cancelState.cancelled || job.signal?.aborted) {
          job.cleanupAbortListener();
          job.reject(createCancelledQueueError(job.scopeId));
          continue;
        }

        activeJob = job;

        try {
          if (hasCompletedAnyRequest && job.pacingMs > 0) {
            const elapsedSinceLast = Date.now() - lastRequestCompletedAt;
            const remainingWaitMs = Math.max(0, job.pacingMs - elapsedSinceLast);
            if (remainingWaitMs > 0) {
              if (typeof job.onQueueUpdate === "function") {
                job.onQueueUpdate("QUEUE_PACING_WAITING", {
                  queueStatus: "PACING_WAIT",
                  queuePosition: 1,
                  queueLength: 1 + pendingJobs.length,
                  pacingMs: job.pacingMs,
                  pacingWaitMs: remainingWaitMs,
                  pacingStartedAt: new Date().toISOString()
                });
              }
              await waitAbortable(remainingWaitMs, job.signal, job.cancelState);
            }
          }

          if (job.cancelState.cancelled || job.signal?.aborted) {
            throw createCancelledQueueError(job.scopeId);
          }

          if (typeof job.onQueueUpdate === "function") {
            job.onQueueUpdate("QUEUE_ACTIVE", {
              queueStatus: "ACTIVE",
              queuePosition: 1,
              queueLength: 1 + pendingJobs.length,
              pacingMs: job.pacingMs
            });
          }

          let didRunTask = false;
          try {
            didRunTask = true;
            const result = await job.task({
              signal: job.effectiveSignal,
              pacingMs: job.pacingMs,
              queuePosition: 1
            });
            job.resolve(result);
          } finally {
            if (didRunTask) {
              hasCompletedAnyRequest = true;
              lastRequestCompletedAt = Date.now();
            }
          }
        } catch (err) {
          job.reject(err);
        } finally {
          job.cleanupAbortListener();
          activeJob = null;
        }
      }
    } finally {
      isDraining = false;
      if (pendingJobs.length > 0) {
        void drain();
      }
    }
  }

  function enqueue({
    task,
    signal,
    scopeId = null,
    pacingMs: jobPacingMs,
    onQueueUpdate
  } = {}) {
    if (typeof task !== "function") {
      return Promise.reject(new Error("Queue task must be a function"));
    }

    const resolvedPacingMs =
      jobPacingMs !== undefined && jobPacingMs !== null
        ? Math.max(0, Number(jobPacingMs) || 0)
        : defaultPacingMs;

    if (signal?.aborted) {
      return Promise.reject(createCancelledQueueError(scopeId));
    }

    return new Promise((resolve, reject) => {
      const jobController = new AbortController();
      const cancelState = {
        cancelled: false,
        scopeId,
        onCancel: null
      };

      const cancelJob = () => {
        if (cancelState.cancelled) return;
        cancelState.cancelled = true;
        jobController.abort();
        if (typeof cancelState.onCancel === "function") {
          cancelState.onCancel();
        }
      };

      const onExternalAbort = () => {
        cancelJob();
      };

      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const cleanupAbortListener = () => {
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onExternalAbort);
        }
      };

      const job = {
        task,
        signal,
        effectiveSignal: jobController.signal,
        scopeId,
        pacingMs: resolvedPacingMs,
        onQueueUpdate,
        cancelState,
        cancelJob,
        cleanupAbortListener,
        resolve,
        reject
      };

      pendingJobs.push(job);
      if (activeJob || pendingJobs.length > 1) {
        notifyPendingPositions();
      }
      void drain();
    });
  }

  function cancelScope(scopeId) {
    if (!scopeId) return 0;
    let cancelledCount = 0;

    if (activeJob && activeJob.scopeId === scopeId) {
      activeJob.cancelJob();
      cancelledCount++;
    }

    for (let i = pendingJobs.length - 1; i >= 0; i--) {
      const pending = pendingJobs[i];
      if (pending && pending.scopeId === scopeId) {
        pendingJobs.splice(i, 1);
        pending.cancelJob();
        pending.cleanupAbortListener();
        pending.reject(createCancelledQueueError(scopeId));
        cancelledCount++;
      }
    }

    if (cancelledCount > 0) {
      notifyPendingPositions();
    }
    return cancelledCount;
  }

  function _resetForTesting() {
    while (pendingJobs.length > 0) {
      const pending = pendingJobs.shift();
      if (pending) {
        pending.cancelJob();
        pending.cleanupAbortListener();
        pending.reject(createCancelledQueueError(pending.scopeId));
      }
    }
    if (activeJob) {
      activeJob.cancelJob();
    }
    activeJob = null;
    isDraining = false;
    hasCompletedAnyRequest = false;
    lastRequestCompletedAt = 0;
  }

  return {
    enqueue,
    cancelScope,
    getSnapshot,
    _resetForTesting
  };
}

export const sharedAiRequestQueue = createAiRequestQueue();
