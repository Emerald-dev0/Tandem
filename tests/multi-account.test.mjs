import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
process.env.ALLOW_MEMORY_STORAGE = "true";
delete process.env.DATABASE_URL;

const store = await import("../dist/store.js");
const { getStorage } = await import("../dist/storage.js");
const { encrypt } = await import("../dist/vault.js");

test("multi-account: add two Vercel accounts, switch active, isolation", async () => {
  const a = await store.saveConnection(101, "vercel", "token-one-secret", "@alice", "oauth", { mode: "add" });
  const b = await store.saveConnection(101, "vercel", "token-two-secret", "@bob", "oauth", { mode: "add" });
  assert.notEqual(a.accountId, b.accountId);
  assert.equal(a.label, "@alice");

  const list = await store.listConnections(101, "vercel");
  assert.equal(list.length, 2);
  assert.equal(list.filter((c) => c.active).length, 1);
  assert.ok(!JSON.stringify(list).includes("token-one-secret"), "list must never carry tokens");

  // Newest added is active; switching works and token follows the account.
  assert.equal((await store.getConnection(101, "vercel")).token, "token-two-secret");
  await store.setActiveAccount(101, "vercel", a.accountId);
  const active = await store.getConnection(101, "vercel");
  assert.equal(active.token, "token-one-secret");
  assert.equal(active.label, "@alice");

  // Another user cannot read, switch or disconnect these accounts.
  assert.equal(await store.getConnection(202, "vercel"), undefined);
  assert.equal(await store.setActiveAccount(202, "vercel", a.accountId), undefined);
  assert.equal(await store.removeConnection(202, "vercel", a.accountId), undefined);
  assert.equal((await store.listConnections(101, "vercel")).length, 2);

  // Disconnect one account leaves the other, and active falls forward.
  await store.removeConnection(101, "vercel", a.accountId);
  const rest = await store.listConnections(101, "vercel");
  assert.equal(rest.length, 1);
  assert.equal(rest[0].accountId, b.accountId);
  assert.equal(rest[0].active, true);
  assert.equal((await store.getConnection(101, "vercel")).token, "token-two-secret");
});

test("multi-account: reconnect same identity updates in place, replace targets one slot", async () => {
  const first = await store.saveConnection(303, "github", "gh-old", "@octo", "oauth");
  const again = await store.saveConnection(303, "github", "gh-new", "@octo", "oauth");
  assert.equal(first.accountId, again.accountId);
  assert.equal((await store.listConnections(303, "github")).length, 1);
  assert.equal((await store.getConnection(303, "github")).token, "gh-new");

  const second = await store.saveConnection(303, "github", "gh-two", "@other", "pat", { mode: "add" });
  await store.saveConnection(303, "github", "gh-replaced", "@renamed", "pat", {
    mode: "replace",
    accountId: second.accountId,
  });
  const list = await store.listConnections(303, "github");
  assert.equal(list.length, 2);
  assert.equal((await store.getConnection(303, "github", first.accountId)).token, "gh-new");
  assert.equal((await store.getConnection(303, "github", second.accountId)).token, "gh-replaced");
});

test("multi-account: legacy v1 connection reads as account 1 and migrates on save", async () => {
  const legacy = {
    vercel: {
      provider: "vercel",
      identity: "@legacy",
      connectedAt: new Date().toISOString(),
      authType: "oauth",
      tokenEnc: encrypt("legacy-token", "404:vercel"),
    },
  };
  await getStorage().set("tandem:conns:404", JSON.stringify(legacy));
  const conn = await store.getConnection(404, "vercel");
  assert.equal(conn.token, "legacy-token");
  assert.equal(conn.label, "@legacy");
  assert.equal(conn.active, true);

  await store.saveConnection(404, "vercel", "second-token", "@second", "oauth", { mode: "add" });
  const list = await store.listConnections(404, "vercel");
  assert.equal(list.length, 2);
  assert.equal((await store.getConnection(404, "vercel", conn.accountId)).token, "legacy-token");
});

test("multi-account: vault AAD binds account, ciphertext cannot move slots", async () => {
  const a = await store.saveConnection(505, "render", "render-a", "team-a", "pat", { mode: "add" });
  const b = await store.saveConnection(505, "render", "render-b", "team-b", "pat", { mode: "add" });
  const raw = JSON.parse(await getStorage().get("tandem:conns:505"));
  const accounts = raw.render.accounts;
  const encA = accounts.find((x) => x.accountId === a.accountId).tokenEnc;
  const encB = accounts.find((x) => x.accountId === b.accountId).tokenEnc;
  assert.notEqual(encA, encB);
  // Swap ciphertexts: decryption under the other account AAD must fail,
  // and getConnection must not silently return the other account token.
  accounts.find((x) => x.accountId === a.accountId).tokenEnc = encB;
  await getStorage().set("tandem:conns:505", JSON.stringify(raw));
  await assert.rejects(() => store.getConnection(505, "render", a.accountId));
});

test("oauth state carries add/replace slot binding", async () => {
  await store.saveOAuthState("nonce-slot", 606, "vercel", { mode: "add" });
  const peeked = await store.peekOAuthState("nonce-slot");
  assert.equal(peeked.mode, "add");
  const consumed = await store.consumeOAuthState("nonce-slot");
  assert.equal(consumed.mode, "add");
  assert.equal(await store.consumeOAuthState("nonce-slot"), null);
});

test("per-account Vercel team metadata is stored per account", async () => {
  const a = await store.saveConnection(707, "vercel", "tok-a", "@a", "oauth", { mode: "add" });
  const b = await store.saveConnection(707, "vercel", "tok-b", "@b", "oauth", { mode: "add" });
  await store.updateConnectionMeta(707, "vercel", a.accountId, { teamId: "team_1", teamSlug: "a-team" });
  assert.equal((await store.getConnection(707, "vercel", a.accountId)).teamSlug, "a-team");
  assert.equal((await store.getConnection(707, "vercel", b.accountId)).teamSlug, undefined);
});
