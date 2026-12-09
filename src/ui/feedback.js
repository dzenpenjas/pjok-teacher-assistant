// Centralized non-blocking toast feedback and unsaved form guard
let currentDirtyGuard = null;

export function registerDirtyGuard(guardFn) {
  currentDirtyGuard = guardFn;
}

export function unregisterDirtyGuard() {
  currentDirtyGuard = null;
}

export function isFormDirty() {
  if (typeof currentDirtyGuard === "function") {
    try {
      return Boolean(currentDirtyGuard());
    } catch (_) {
      return false;
    }
  }
  return false;
}

export function confirmIfDirty() {
  if (isFormDirty()) {
    const ok = window.confirm("Ada perubahan yang belum disimpan.\n\nKeluar tanpa menyimpan?");
    if (ok) {
      unregisterDirtyGuard();
      return true;
    }
    return false;
  }
  return true;
}

export function showToast(message, durationMs = 2200) {
  if (typeof document === "undefined") return;
  const duration = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : 2200;
  const existing = typeof document.querySelector === "function" ? document.querySelector(".app-toast") : null;
  if (existing && typeof existing.remove === "function") {
    existing.remove();
  }
  if (!document.body || typeof document.createElement !== "function") return;
  const toast = document.createElement("div");
  toast.className = "app-toast";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => {
    if (toast.parentNode && typeof toast.remove === "function") {
      toast.remove();
    }
  }, duration);
}

let activeModalDismiss = null;

export function clearWorkspaceFeedback() {
  unregisterDirtyGuard();
  activeModalDismiss?.();
  document.querySelector?.(".app-toast")?.remove?.();
}

function renderFeedbackDialog({
  title = "Konfirmasi Tindakan",
  message = "",
  confirmText = "OK",
  cancelText = "Batal",
  pendingText = "",
  danger = false,
  showCancel = true,
  role = "alertdialog",
  titleColor = null
} = {}) {
  return new Promise((resolve) => {
    if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") {
      resolve(showCancel ? false : true);
      return;
    }

    if (typeof activeModalDismiss === "function") {
      activeModalDismiss();
    }

    const existing = typeof document.querySelector === "function"
      ? document.querySelector(".confirm-dialog-backdrop")
      : null;
    if (existing && typeof existing.remove === "function") {
      existing.remove();
    }

    const previouslyFocused = document.activeElement || null;

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop confirm-dialog-backdrop";
    backdrop.style.zIndex = "99999";
    backdrop.style.position = "fixed";
    backdrop.style.inset = "0";

    const modal = document.createElement("div");
    modal.className = "modal-card confirm-dialog-card";
    modal.style.maxWidth = "460px";
    modal.style.margin = "auto";
    modal.setAttribute("role", role);
    modal.setAttribute("aria-modal", "true");

    const headerRow = document.createElement("div");
    headerRow.className = "modal-header-row";

    const titleEl = document.createElement("h3");
    titleEl.className = "modal-title";
    titleEl.id = "confirm-dialog-title";
    titleEl.style.fontSize = "1.15rem";
    titleEl.style.fontWeight = "800";
    titleEl.style.margin = "0";
    titleEl.style.color = titleColor || (danger ? "var(--color-danger, #DC2626)" : "var(--color-text)");
    titleEl.textContent = title;
    modal.setAttribute("aria-labelledby", "confirm-dialog-title");

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "modal-close-btn";
    closeBtn.textContent = "✕";
    closeBtn.setAttribute("aria-label", "Tutup");

    headerRow.append(titleEl, closeBtn);

    const body = document.createElement("div");
    body.className = "confirm-dialog-body";
    body.style.margin = "14px 0 20px";

    const msgParagraph = document.createElement("p");
    msgParagraph.style.whiteSpace = "pre-line";
    msgParagraph.style.lineHeight = "1.5";
    msgParagraph.style.fontSize = "0.95rem";
    msgParagraph.style.color = "var(--color-text)";
    msgParagraph.textContent = message;
    body.append(msgParagraph);

    const footer = document.createElement("div");
    footer.className = "confirm-dialog-actions";
    footer.style.display = "flex";
    footer.style.gap = "10px";
    footer.style.justifyContent = "flex-end";
    footer.style.flexWrap = "wrap";
    footer.style.marginTop = "16px";

    let cancelBtn = null;
    if (showCancel) {
      cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn-tool compact-action";
      cancelBtn.style.minWidth = "96px";
      cancelBtn.style.minHeight = "44px";
      cancelBtn.style.cursor = "pointer";
      cancelBtn.style.touchAction = "manipulation";
      cancelBtn.textContent = cancelText;
      footer.append(cancelBtn);
    }

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = danger
      ? "btn-tool btn-tool-danger compact-action"
      : "primary-action compact-action";
    confirmBtn.style.minWidth = "130px";
    confirmBtn.style.minHeight = "44px";
    confirmBtn.style.cursor = "pointer";
    confirmBtn.style.touchAction = "manipulation";
    confirmBtn.textContent = confirmText;

    footer.append(confirmBtn);

    modal.append(headerRow, body, footer);
    backdrop.append(modal);
    document.body.appendChild(backdrop);

    let isHandled = false;
    let isExecuting = false;

    function onKeyDown(e) {
      if (e && e.key === "Escape") {
        if (typeof e.preventDefault === "function") {
          e.preventDefault();
        }
        cleanup(false);
      }
    }

    const dismissCurrent = () => cleanup(false);
    activeModalDismiss = dismissCurrent;

    if (typeof document.addEventListener === "function") {
      document.addEventListener("keydown", onKeyDown);
    }

    function cleanup(result) {
      if (isHandled) return;
      isHandled = true;
      if (activeModalDismiss === dismissCurrent) {
        activeModalDismiss = null;
      }
      if (typeof document.removeEventListener === "function") {
        document.removeEventListener("keydown", onKeyDown);
      }
      if (backdrop.parentNode && typeof backdrop.parentNode.removeChild === "function") {
        backdrop.parentNode.removeChild(backdrop);
      } else if (typeof backdrop.remove === "function") {
        backdrop.remove();
      }
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        try {
          previouslyFocused.focus();
        } catch (_) {}
      }
      resolve(result);
    }

    if (cancelBtn) {
      cancelBtn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();
        cleanup(false);
      });
    }

    closeBtn.addEventListener("click", (e) => {
      if (e && typeof e.preventDefault === "function") e.preventDefault();
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      cleanup(false);
    });

    backdrop.addEventListener("click", (e) => {
      if (e && e.target === backdrop) {
        cleanup(false);
      }
    });

    confirmBtn.addEventListener("click", (e) => {
      if (e && typeof e.preventDefault === "function") e.preventDefault();
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      if (isExecuting || isHandled) return; // Cegah eksekusi ganda
      isExecuting = true;
      confirmBtn.disabled = true;
      if (cancelBtn) {
        cancelBtn.disabled = true;
      }
      closeBtn.disabled = true;
      confirmBtn.style.opacity = "0.6";
      confirmBtn.style.cursor = "not-allowed";
      if (pendingText) {
        confirmBtn.textContent = pendingText;
      }
      cleanup(true);
    });

    const initialFocusTarget = showCancel && danger && cancelBtn ? cancelBtn : confirmBtn;
    if (initialFocusTarget && typeof initialFocusTarget.focus === "function") {
      try {
        initialFocusTarget.focus();
      } catch (_) {}
    }
  });
}

export function showConfirmModal({
  title = "Konfirmasi Tindakan",
  message = "Apakah Anda yakin ingin melanjutkan tindakan ini?",
  confirmText = "Hapus Permanen",
  cancelText = "Batal",
  pendingText = "",
  danger = true
} = {}) {
  return renderFeedbackDialog({
    title,
    message,
    confirmText,
    cancelText,
    pendingText,
    danger,
    showCancel: true,
    role: "alertdialog"
  });
}

export function showInfoModal({
  title = "Informasi",
  message = "",
  buttonText = "Tutup",
  tone = "info"
} = {}) {
  const titleColor = tone === "error"
    ? "var(--color-danger, #DC2626)"
    : tone === "success"
      ? "var(--color-primary, #116149)"
      : "var(--color-text)";

  return renderFeedbackDialog({
    title,
    message,
    confirmText: buttonText,
    danger: false,
    showCancel: false,
    role: tone === "error" ? "alertdialog" : "dialog",
    titleColor
  }).then(() => true);
}
