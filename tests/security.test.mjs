// Regression tests for the 2027-01-01 audit fixes. Run: npm test
// (builds dist/ first). No network: provider/Telegram calls are not made
// on the paths exercised here; env is pinned to fake values.
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:fake-test-token";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret-123456";
process.env.GITHUB_WEBHOOK_SECRET = "test-github-secret";
process.env.CRON_SECRET = "test-cron-secret";
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const vault = await import("../dist/vault.js");
const store = await import("../dist/store.js");
const storage = await import("../dist/storage.js");
const { parseRepo } = await import("../dist/providers/http.js");
const { looksSecret, askConfirm, runConfirm } = await import("../dist/commands/shared.js");
const nlp = await import("../dist/nlp.js");
const wf = await import("../dist/workflows.js");

function mockRes() {
  return {
    code: 0, headers: {}, body: "",
    status(c) { this.code = c; return this; },
    json(o) { this.body = JSON.stringify(o); return this; },
    send(h) { this.body = String(h); return this; },
    writeHead(c, h) { this.code = c; this.headers = h ?? {}; },
    end() {},
  };
}

test("vault roundtrip, AAD binding, tamper and malformed rejection", () => {
  const packed = vault.encrypt("tok-123", "42:github");
  assert.equal(vault.decrypt(packed, "42:github"), "tok-123");
  assert.throws(() => vault.decrypt(packed, "99:github")); // transplanted ciphertext
  assert.throws(() => vault.decrypt(packed)); // missing AAD
  const tampered = packed.slice(0, -2) + (packed.endsWith("00") ? "ff" : "00");
  assert.throws(() => vault.decrypt(tampered, "42:github"));
  assert.throws(() => vault.decrypt("v1:zz:zz:zz"));
  assert.throws(() => vault.decrypt("v1:aa:bb:cc:dd"));
  assert.equal(vault.hmacVerify("", "body", "abc"), false);
  assert.equal(vault.timingSafeEqualStr("secret", "secret"), true);
  assert.equal(vault.timingSafeEqualStr("secret", "secreX"), false);
  assert.equal(vault.timingSafeEqualStr("", ""), false);
});

test("oauth state is hashed at rest, peek does not consume, consume is single-use", async () => {
  storage._resetStorageForTests();
  await store.saveOAuthState("nonce-abc", 7, "github");
  const keys = await storage.getStorage().list("tandem:oauth:state:");
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes("nonce-abc"), "raw nonce must not be the storage key");
  const peeked = await store.peekOAuthState("nonce-abc");
  assert.equal(peeked.userId, 7); assert.equal(peeked.provider, "github");
  const [a, b] = await Promise.all([store.consumeOAuthState("nonce-abc"), store.consumeOAuthState("nonce-abc")]);
  assert.equal([a, b].filter(Boolean).length, 1, "exactly one concurrent consume wins");
  assert.equal(await store.consumeOAuthState("nonce-abc"), null);
});

test("parseRepo rejects path traversal segments", () => {
  assert.equal(parseRepo("../user"), null);
  assert.equal(parseRepo("owner/.."), null);
  assert.equal(parseRepo("owner/repo..x"), null);
  assert.deepEqual(parseRepo("octo/calder-api"), { owner: "octo", repo: "calder-api" });
});

test("looksSecret catches generic provider tokens, not sentences", () => {
  assert.equal(looksSecret("ghp_1234567890abcdef"), true);
  assert.equal(looksSecret("aB3dEf6hIjKlMnOpQrStUvWxYz0123456789abcd"), true);
  assert.equal(looksSecret("deploy my app to vercel please"), false);
  assert.equal(looksSecret("list my repos"), false);
});

test("confirmation only runs for the requesting user and chat, once", async () => {
  let ran = 0;
  let captured;
  const ctx = {
    from: { id: 42 }, chat: { id: 42 },
    reply: async (text, extra) => { captured = extra; return {}; },
  };
  await askConfirm(ctx, "test", "Sure?", "Yes", async () => { ran++; });
  const key = captured.reply_markup.inline_keyboard[0][0].callback_data.replace("confirm:", "");
  assert.equal(await runConfirm(key, { from: { id: 99 }, chat: { id: 42 } }), false);
  assert.equal(ran, 0);
  assert.equal(await runConfirm(key, { from: { id: 42 }, chat: { id: 42 } }), true);
  assert.equal(ran, 1);
  assert.equal(await runConfirm(key, { from: { id: 42 }, chat: { id: 42 } }), false);
});

test("nlp: push is not a deploy, connect/help parse exact", () => {
  assert.notEqual(nlp.parse("push my-app")?.command, "deploy");
  assert.equal(nlp.parse("connect github")?.command, "connect");
  assert.equal(nlp.parse("help")?.command, "help");
  const ship = nlp.parse("create workflow called ship-it for my-app");
  assert.ok(!(ship?.command === "run" && ship?.confidence === "exact"), "must not exact-run ship-it");
});

test("workflow with missing providers is partial, never complete", async () => {
  storage._resetStorageForTests();
  const ship = wf.findWorkflow("ship-it");
  const task = await wf.runWorkflow(ship, {
    userId: 5, args: ["my-app"], conn: async () => null, note: () => {},
  });
  assert.equal(task.status, "partial");
  assert.ok(task.steps.every((s) => s.status === "skipped"));
  assert.ok(wf.renderTask(task).includes("partially"));
  assert.ok(!wf.renderTask({ ...task, steps: [{ label: "<b>x</b>", status: "done", detail: "<script>" }] }).includes("<script>"));
});

test("telegram webhook rejects forged updates, GET health leaks nothing", async () => {
  const handler = (await import("../pages/api/telegram.js")).default;
  const forged = mockRes();
  await handler(
    { method: "POST", headers: {}, body: JSON.stringify({ update_id: 1, message: { text: "/repo-delete x" } }) },
    forged
  );
  assert.equal(forged.code, 401);
  const wrong = mockRes();
  await handler(
    { method: "POST", headers: { "x-telegram-bot-api-secret-token": "wrong" }, body: "{}" },
    wrong
  );
  assert.equal(wrong.code, 401);
  const health = mockRes();
  await handler({ method: "GET", headers: {} }, health);
  assert.equal(health.code, 200);
  assert.ok(!health.body.includes("webhook"), "public health must not leak webhook details");
  assert.ok(!health.body.includes("@"), "public health must not leak bot username");
});

test("github webhook fails closed, verifies HMAC, dedups deliveries", async () => {
  storage._resetStorageForTests();
  const handler = (await import("../pages/api/webhooks/github.js")).default;
  const body = JSON.stringify({ zen: "hi" });
  const sign = (b) => "sha256=" + crypto.createHmac("sha256", "test-github-secret").update(b).digest("hex");
  const req = (headers) => ({
    method: "POST", headers,
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  });
  const bad = mockRes();
  await handler(req({ "x-hub-signature-256": "sha256=deadbeef", "x-github-event": "ping" }), bad);
  assert.equal(bad.code, 401);
  const good = mockRes();
  await handler(req({ "x-hub-signature-256": sign(body), "x-github-event": "ping", "x-github-delivery": "d1" }), good);
  assert.equal(good.code, 200);
  const replay = mockRes();
  await handler(req({ "x-hub-signature-256": sign(body), "x-github-event": "ping", "x-github-delivery": "d1" }), replay);
  assert.equal(replay.code, 200);
  assert.ok(replay.body.includes("duplicate"));
});

test("oauth callback without state binds nothing", async () => {
  storage._resetStorageForTests();
  const handler = (await import("../pages/api/oauth/callback.js")).default;
  const res = mockRes();
  await handler({ method: "GET", query: { installation_id: "12345" } }, res);
  assert.ok(res.body.includes("Connection failed"));
  assert.equal(await store.getConnection(999, "github"), undefined);
});

test("cron rejects wrong secret and wrong method", async () => {
  const handler = (await import("../pages/api/cron/digest.js")).default;
  const wrong = mockRes();
  await handler({ method: "GET", headers: { authorization: "Bearer nope" } }, wrong);
  assert.equal(wrong.code, 401);
  const put = mockRes();
  await handler({ method: "PUT", headers: { authorization: "Bearer test-cron-secret" } }, put);
  assert.equal(put.code, 405);
});
