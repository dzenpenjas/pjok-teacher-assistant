import { createId } from "../data/models.js";

export const OFFLINE_ACCESS_MS = 7 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function accountWorkspaceId(userId) {
  if (!UUID.test(userId)) throw new Error("Identitas akun Supabase tidak valid.");
  return `supabase:${userId.toLowerCase()}`;
}

export function createSupabaseAuth(config, sdk = globalThis.supabase) {
  const url = config.url.trim();
  const key = config.publishableKey.trim();
  if (!url && !key) return null;
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url) || !/^sb_publishable_[\w-]+$/.test(key)) {
    throw new Error("Konfigurasi Supabase belum lengkap. Gunakan URL project Supabase dan publishable key.");
  }
  if (typeof sdk?.createClient !== "function") throw new Error("Modul Supabase Auth tidak tersedia.");
  const storageKey = `pjokTeacherAssistant.auth:${new URL(url).hostname}`;
  const client = sdk.createClient(url, key, {
    auth: {
      storageKey,
      flowType: "pkce",
      detectSessionInUrl: false,
      persistSession: true,
      autoRefreshToken: true
    }
  });
  return { auth: client.auth, client, storageKey };
}

function networkFailure(error) {
  return error?.name === "AuthRetryableFetchError" || error?.name === "TypeError" ||
    [0, 502, 503, 504].includes(error?.status);
}

export function createAccountController({
  auth, storageKey, storage, online = () => navigator.onLine !== false, now = Date.now, onChange
}) {
  const permitKey = `${storageKey}:offline-access`;
  let state = { status: "initializing" };
  let operation = 0;
  let explicitLogin = false;

  function publish(next) {
    state = next;
    onChange?.(next);
  }

  function readPermit() {
    try {
      const value = JSON.parse(storage.getItem(permitKey));
      if (UUID.test(value?.userId) && typeof value?.email === "string" &&
          typeof value?.grantId === "string" && Number.isFinite(value?.verifiedAt)) return value;
    } catch {}
    return null;
  }

  function usableOffline(permit) {
    const age = permit ? now() - permit.verifiedAt : Infinity;
    return age >= 0 && age < OFFLINE_ACCESS_MS;
  }

  function memberState(status, permit) {
    publish({ status, userId: permit.userId, email: permit.email, grantId: permit.grantId });
  }

  function accept(user, previous, { newGrant = false } = {}) {
    accountWorkspaceId(user?.id);
    const sameAccount = previous?.userId === user.id;
    if (!newGrant && !sameAccount) throw new Error("Sesi akun berubah.");
    const permit = {
      userId: user.id,
      email: user.email ?? "",
      grantId: !newGrant && sameAccount ? previous.grantId : createId("grant"),
      verifiedAt: now()
    };
    storage.setItem(permitKey, JSON.stringify(permit));
    memberState("authenticated-online", permit);
  }

  function expire() {
    storage.removeItem(permitKey);
    publish({ status: "session-expired", message: "Sesi berakhir. Masuk kembali dengan koneksi internet." });
  }

  async function restore() {
    if (explicitLogin || state.status === "password-recovery") return;
    const ticket = ++operation;
    const permit = readPermit();
    if (!permit) {
      publish({ status: "unauthenticated" });
      return;
    }
    if (!online()) {
      if (usableOffline(permit)) memberState("authenticated-offline", permit);
      else expire();
      return;
    }
    try {
      const { data, error } = await auth.getUser();
      if (ticket !== operation || readPermit()?.grantId !== permit.grantId) return;
      if (error) throw error;
      if (data?.user?.id !== permit.userId) {
        expire();
        return;
      }
      accept(data.user, permit);
    } catch (error) {
      if (ticket !== operation || readPermit()?.grantId !== permit.grantId) return;
      if (networkFailure(error) && usableOffline(permit)) memberState("authenticated-offline", permit);
      else if (networkFailure(error)) {
        publish({ status: "authentication-error", message: "Server autentikasi belum dapat dihubungi." });
      } else expire();
    }
  }

  async function signIn(email, password) {
    if (explicitLogin) return;
    if (!online()) {
      publish({ status: "authentication-error", message: "Masuk memerlukan koneksi internet." });
      return;
    }
    explicitLogin = true;
    const ticket = ++operation;
    publish({ status: "authenticating" });
    try {
      storage.removeItem(permitKey);
      const { data, error } = await auth.signInWithPassword({ email, password });
      if (ticket !== operation) return;
      if (error || !data?.session || !data?.user) throw error ?? new Error();
      publish({ status: "account-switching" });
      accept(data.user, null, { newGrant: true });
    } catch (error) {
      if (ticket !== operation) return;
      publish({
        status: "authentication-error",
        message: networkFailure(error) ? "Koneksi ke server autentikasi gagal." : "Gagal masuk. Periksa email dan kata sandi."
      });
    } finally {
      explicitLogin = false;
    }
  }

  async function signOut() {
    ++operation;
    // Revoke local access before waiting on any SDK or network work.
    publish({ status: "unauthenticated" });
    storage.removeItem(permitKey);
    try {
      const { error } = await auth.signOut({ scope: "local" });
      if (!error) return;
    } catch {}
    storage.removeItem(storageKey);
    storage.removeItem(`${storageKey}-code-verifier`);
  }

  async function sendPasswordReset(email, redirectTo) {
    if (!online()) throw new Error("Pemulihan kata sandi memerlukan koneksi internet.");
    const { error } = await auth.resetPasswordForEmail(email, { redirectTo });
    if (error) throw new Error("Permintaan pemulihan belum dapat dikirim.");
  }

  async function recover(code) {
    const ticket = ++operation;
    storage.removeItem(permitKey);
    publish({ status: "initializing" });
    try {
      if (!code || !online()) throw new Error();
      const { data, error } = await auth.exchangeCodeForSession(code);
      if (ticket !== operation) return;
      if (error || !data?.session) throw new Error();
      publish({ status: "password-recovery" });
    } catch {
      if (ticket !== operation) return;
      publish({ status: "authentication-error", message: "Tautan pemulihan tidak dapat digunakan. Minta tautan baru." });
    }
  }

  async function updatePassword(password) {
    if (state.status !== "password-recovery" || !online()) throw new Error("Sesi pemulihan belum siap.");
    const { error } = await auth.updateUser({ password });
    if (error) throw new Error("Kata sandi belum dapat disimpan. Periksa persyaratan kata sandi.");
    await signOut();
  }

  function handleStorageChange(key) {
    if (key !== permitKey && key !== null) return;
    const permit = readPermit();
    if (permit?.grantId && permit.grantId === state.grantId) return;
    if (explicitLogin) return;
    ++operation;
    publish({ status: "unauthenticated" });
  }

  function allows(identity) {
    const permit = readPermit();
    return Boolean(identity && permit && identity.grantId === permit.grantId &&
      identity.userId === permit.userId && identity.grantId === state.grantId &&
      (state.status === "authenticated-online" || (state.status === "authenticated-offline" && usableOffline(permit))));
  }

  auth.onAuthStateChange((event) => {
    // Supabase can emit SIGNED_OUT before getUser returns its error. A network
    // restoration decides separately whether the existing offline permit is usable.
    if (event === "SIGNED_OUT" && state.status === "authenticated-online" && online()) expire();
  });

  return { restore, signIn, signOut, sendPasswordReset, recover, updatePassword, handleStorageChange, allows };
}
