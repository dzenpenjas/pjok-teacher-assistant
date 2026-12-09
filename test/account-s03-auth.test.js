import test from "node:test";
import assert from "node:assert/strict";
import { createAccountController, createSupabaseAuth, OFFLINE_ACCESS_MS } from "../src/services/account-auth.js";

const a = { id: "11111111-1111-4111-8111-111111111111", email: "a@example.test" };

function environment() {
  const map = new Map();
  const storage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key)
  };
  const existing = { data: { user: a, session: { user: a } }, error: null };
  const state = { connected: true, clock: 100, restored: existing, login: existing, serverCalls: 0 };
  const auth = {
    onAuthStateChange(callback) { state.emit = callback; },
    async signInWithPassword() { return state.login; },
    async getUser() { state.serverCalls++; return state.restored; },
    async signOut(options) {
      state.signOutScope = options.scope;
      if (!state.connected) throw new TypeError("offline");
      return { error: null };
    },
    async resetPasswordForEmail(email, { redirectTo }) {
      state.reset = { email, redirectTo };
      return { error: null };
    },
    async exchangeCodeForSession() { return existing; },
    async updateUser({ password }) { state.passwordUpdated = Boolean(password); return { error: null }; }
  };
  const changes = [];
  const create = (onChange = (value) => changes.push(value)) => createAccountController({
    auth, storage, storageKey: "auth-test", online: () => state.connected, now: () => state.clock, onChange
  });
  return { state, changes, create, storage, auth };
}

test("client accepts only hosted HTTPS project URLs with publishable keys", () => {
  assert.equal(createSupabaseAuth({ url: "", publishableKey: "" }), null);
  const sdk = { createClient: (url, key, options) => ({ auth: { url, key, options } }) };
  const config = { url: "https://example.supabase.co", publishableKey: "sb_publishable_test" };
  const result = createSupabaseAuth(config, sdk);
  assert.equal(result.auth.options.auth.flowType, "pkce");
  assert.equal(result.auth.options.auth.autoRefreshToken, true);
  assert.throws(() => createSupabaseAuth({ ...config, publishableKey: "sb_secret_example" }, sdk));
  assert.throws(() => createSupabaseAuth({ ...config, url: "https://other.example.test" }, sdk));
});

test("login fails closed and first login requires a network connection", async () => {
  const { state, changes, create } = environment();
  const auth = create();
  await auth.restore();
  assert.equal(changes.at(-1).status, "unauthenticated");
  state.connected = false;
  await auth.signIn(a.email, "fixture");
  assert.equal(changes.at(-1).status, "authentication-error");
  state.connected = true;
  state.login = { error: { status: 400, message: "do not expose raw auth errors" } };
  await auth.signIn(a.email, "fixture");
  assert.equal(changes.at(-1).status, "authentication-error");
  assert.doesNotMatch(changes.at(-1).message, /do not expose/);
});

test("online restoration validates the server user and offline restoration uses a bounded permit", async () => {
  const { state, changes, create } = environment();
  await create().signIn(a.email, "fixture");
  const authenticated = changes.at(-1);
  assert.equal(authenticated.status, "authenticated-online");
  const restored = create();
  await restored.restore();
  assert.equal(state.serverCalls, 1);
  assert.equal(changes.at(-1).grantId, authenticated.grantId);
  state.connected = false;
  const offline = create();
  await offline.restore();
  assert.equal(state.serverCalls, 1);
  assert.equal(changes.at(-1).status, "authenticated-offline");
  assert.equal(offline.allows(authenticated), true);
  state.clock += OFFLINE_ACCESS_MS;
  assert.equal(offline.allows(authenticated), false);
  await offline.restore();
  assert.equal(changes.at(-1).status, "session-expired");
});

test("network refresh failure and an expired or invalid session have different outcomes", async () => {
  const { state, changes, create } = environment();
  const controller = create();
  await controller.signIn(a.email, "fixture");
  state.restored = { error: { name: "AuthRetryableFetchError", status: 0 } };
  await controller.restore();
  assert.equal(changes.at(-1).status, "authenticated-offline");
  state.restored = { error: { status: 401, code: "session_not_found" } };
  await controller.restore();
  assert.equal(changes.at(-1).status, "session-expired");
});

test("offline logout immediately removes the permit, clears saved SDK credentials, and cannot restore", async () => {
  const { state, changes, create, storage } = environment();
  const controller = create();
  await controller.signIn(a.email, "fixture");
  const granted = changes.at(-1);
  storage.setItem("auth-test", "sdk-session");
  state.connected = false;
  await controller.signOut();
  assert.equal(state.signOutScope, "local");
  assert.equal(changes.at(-1).status, "unauthenticated");
  assert.equal(controller.allows(granted), false);
  assert.equal(storage.getItem("auth-test"), null);
  await create().restore();
  assert.equal(changes.at(-1).status, "unauthenticated");
});

test("password recovery stays outside the business workspace until a fresh login", async () => {
  const { state, changes, create } = environment();
  const controller = create();
  const redirectTo = "https://example.test/project/?recovery=1";
  await controller.sendPasswordReset(a.email, redirectTo);
  assert.deepEqual(state.reset, { email: a.email, redirectTo });
  await controller.recover("fixture-code");
  assert.equal(changes.at(-1).status, "password-recovery");
  assert.equal(controller.allows(changes.at(-1)), false);
  await controller.updatePassword("fixture-replacement");
  assert.equal(state.passwordUpdated, true);
  assert.equal(changes.at(-1).status, "unauthenticated");
});

test("a logout in another tab revokes access before its storage event is rendered", async () => {
  const { changes, create, storage } = environment();
  const controller = create();
  await controller.signIn(a.email, "fixture");
  const granted = changes.at(-1);
  const key = "auth-test:offline-access";
  storage.removeItem(key);
  assert.equal(controller.allows(granted), false);
  controller.handleStorageChange(key);
  assert.equal(changes.at(-1).status, "unauthenticated");
});
