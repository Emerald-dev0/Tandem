// Plumbing/flow regression tests: OAuth deep links, webhook dedup,
// version source, deployment config, docs truth. Run after building dist:
//   npm run build:bot && node --test tests/plumbing-flow.test.mjs
// No provider network calls on the paths exercised here; env is pinned
// to fake values. The one exception is the dedup-release test, where bot
// setup is expected to fail with the fake token (that failure is the
// point: the dedup claim must be released so Telegram can retry).
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:fake-token-for-tests";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret";
process.env.GITHUB_WEBHOOK_SECRET = "test-github-secret";
process.env.CRON_SECRET = "test-cron-secret";
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.ENABLE_CLOUDFLARE;
delete process.env.ENABLE_RENDER;

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const store = await import("../dist/store.js");
const storage = await import("../dist/storage.js");
const { VERSION } = await import("../dist/version.js");
const { chunkHtml, parseArgs } = await import("../dist/commands/shared.js");

const root = new URL("../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), "utf8");

function mockRes() {
  return {
    code: 0, headers: {}, body: "",
    status(c) { this.code = c; return this; },
    json(o) { this.body = JSON.stringify(o); return this; },
    send(h) { this.body = String(h); return this; },
    writeHead(c, h) { this.code = c; this.headers = h ?? {}; this.code = c; },
    end() {},
  };
}

test("vercel.json pins the Next.js framework and keeps functions/crons", () => {
  const cfg = JSON.parse(read("vercel.json"));
  assert.equal(cfg.framework, "nextjs");
  assert.equal(cfg.functions["pages/api/telegram.js"].maxDuration, 60);
  assert.equal(cfg.functions["pages/api/oauth/callback.js"].maxDuration, 30);
  assert.deepEqual(cfg.crons, [{ path: "/api/cron/digest", schedule: "0 8 * * *" }]);
});

test("GET /api reports the single-source version and honest scope", async () => {
  const handler = (await import("../pages/api/index.js")).default;
  const res = mockRes();
  handler({ method: "GET", headers: {} }, res);
  assert.equal(res.code, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.version, VERSION);
  assert.match(body.checks, /not verified/);
  const post = mockRes();
  handler({ method: "POST", headers: {} }, post);
  assert.equal(post.code, 405);
});

test("version is not hardcoded in the API routes", () => {
  for (const rel of ["pages/api/telegram.js", "pages/api/index.js"]) {
    const src = read(rel);
    assert.ok(src.includes("dist/version.js"), `${rel} must import VERSION`);
    assert.ok(!src.includes(`"${VERSION}"`), `${rel} must not hardcode the version`);
  }
});

test("oauth start: expired link page links to the bot, not generic t.me", async () => {
  storage._resetStorageForTests();
  await store.setBotUsername("tandem_test_bot");
  const handler = (await import("../pages/api/oauth/start.js")).default;
  const res = mockRes();
  await handler({ method: "GET", query: { provider: "github", state: "bogus-state" } }, res);
  assert.equal(res.code, 400);
  assert.ok(res.body.includes('href="https://t.me/tandem_test_bot"'));
  assert.ok(!res.body.includes('href="https://t.me"'));
  const missing = mockRes();
  await handler({ method: "GET", query: {} }, missing);
  assert.equal(missing.code, 400);
  assert.ok(missing.body.includes("https://t.me/tandem_test_bot"));
});

test("oauth callback: declining deep-links back with oauth_fail and burns state", async () => {
  storage._resetStorageForTests();
  await store.setBotUsername("tandem_test_bot");
  await store.saveOAuthState("decline-nonce", 7, "github");
  const handler = (await import("../pages/api/oauth/callback.js")).default;
  const res = mockRes();
  await handler(
    { method: "GET", query: { provider: "github", state: "decline-nonce", error: "access_denied" } },
    res
  );
  assert.equal(res.code, 302);
  assert.equal(res.headers.Location, "https://t.me/tandem_test_bot?start=oauth_fail_github_declined");
  assert.equal(await store.consumeOAuthState("decline-nonce"), null, "declined state must be burned");
  assert.equal(await store.getConnection(7, "github"), undefined, "declining must save nothing");
});

test("oauth callback: github_app failure is labelled github in the payload", async () => {
  storage._resetStorageForTests();
  await store.setBotUsername("tandem_test_bot");
  await store.saveOAuthState("app-nonce", 7, "github_app");
  const handler = (await import("../pages/api/oauth/callback.js")).default;
  const res = mockRes();
  await handler({ method: "GET", query: { state: "app-nonce", error: "access_denied" } }, res);
  assert.equal(res.headers.Location, "https://t.me/tandem_test_bot?start=oauth_fail_github_declined");
});

test("oauth callback: expired link deep-links back; unknown bot falls back to a page", async () => {
  storage._resetStorageForTests();
  await store.setBotUsername("tandem_test_bot");
  const handler = (await import("../pages/api/oauth/callback.js")).default;
  const expired = mockRes();
  await handler({ method: "GET", query: { provider: "vercel", state: "gone" } }, expired);
  assert.equal(expired.code, 302);
  assert.equal(expired.headers.Location, "https://t.me/tandem_test_bot?start=oauth_fail_vercel_expired");

  storage._resetStorageForTests(); // bot username unknown now
  const page = mockRes();
  await handler({ method: "GET", query: { provider: "github", state: "gone" } }, page);
  assert.equal(page.code, 200);
  assert.ok(page.body.includes("Connection failed"));
  assert.ok(page.body.includes("/connect"));
});

test("telegram webhook: a claimed update_id is a duplicate, not re-handled", async () => {
  storage._resetStorageForTests();
  await storage.getStorage().setNx("tandem:update:99", JSON.stringify({ createdAt: new Date().toISOString() }));
  const handler = (await import("../pages/api/telegram.js")).default;
  const res = mockRes();
  await handler(
    {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "test-webhook-secret" },
      body: JSON.stringify({ update_id: 99, message: { text: "/start" } }),
    },
    res
  );
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("duplicate"));
});

test(
  "telegram webhook: failed handling releases the dedup claim for retry",
  { timeout: 60_000 },
  async () => {
    storage._resetStorageForTests();
    const handler = (await import("../pages/api/telegram.js")).default;
    const req = () => ({
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "test-webhook-secret" },
      body: JSON.stringify({ update_id: 100, message: { text: "/start" } }),
    });
    // Bot setup fails with the fake token, so handling fails. The claim
    // must be released: a Telegram retry must not be told "duplicate".
    const first = mockRes();
    await handler(req(), first);
    assert.notEqual(first.code, 200, "setup with a fake token must fail");
    assert.equal(await storage.getStorage().get("tandem:update:100"), null, "claim released on failure");
    const retry = mockRes();
    await handler(req(), retry);
    assert.ok(!retry.body.includes("duplicate"), "retry after failure is not a duplicate");
    assert.equal(await storage.getStorage().get("tandem:update:100"), null);
  }
);

test("parseArgs keeps quoted values with spaces together", () => {
  assert.deepEqual(
    parseArgs('example.com TXT @ "v=spf1 include:x ~all"'),
    ["example.com", "TXT", "@", "v=spf1 include:x ~all"]
  );
  assert.deepEqual(parseArgs("owner/repo 'a label' plain"), ["owner/repo", "a label", "plain"]);
  assert.deepEqual(parseArgs(""), []);
});

test("chunkHtml never slices inside a tag and respects the limit", () => {
  const long = `<b>${"word ".repeat(2000)}</b> tail &amp; more`;
  const chunks = chunkHtml(long, 3900);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3900, `chunk too long: ${chunk.length}`);
    assert.ok(!/<[^>]*$/.test(chunk.replace(/<\/b>$/, "")), "chunk must not end inside a tag");
  }
  assert.deepEqual(chunkHtml("short <b>text</b>"), ["short <b>text</b>"]);
});

test(".env.example lists every required and held-back variable", () => {
  const env = read(".env.example");
  for (const name of [
    "BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "ENCRYPTION_KEY", "DATABASE_URL",
    "OWNER_TELEGRAM_ID", "OWNER_TELEGRAM_USERNAME", "ALLOW_PUBLIC",
    "GITHUB_WEBHOOK_SECRET", "CRON_SECRET", "SETUP_SECRET",
    "WEBHOOK_URL", "BOT_MODE", "ENABLE_CLOUDFLARE", "ENABLE_RENDER",
  ]) {
    assert.ok(new RegExp(`^${name}=`, "m").test(env), `.env.example missing ${name}`);
  }
});

test("human-facing docs carry no em dashes", () => {
  for (const rel of ["README.md", "SETUP.md", "SECURITY.md", "ORACLE_SETUP.md", ".env.example"]) {
    assert.ok(!read(rel).includes("—"), `${rel} contains an em dash`);
  }
});
