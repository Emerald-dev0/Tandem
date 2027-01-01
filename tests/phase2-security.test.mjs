// Phase 2 security: account-bound confirmations, secret redaction,
// action registry integrity, per-account rate-limit isolation, NLP
// phrases for the new actions. Run: npm test (builds dist/ first).
// No network: in-memory storage, mock Telegram contexts.
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:test-token";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret-0123456789";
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

const store = await import("../dist/store.js");
const storage = await import("../dist/storage.js");
const shared = await import("../dist/commands/shared.js");
const ratelimit = await import("../dist/ratelimit.js");
const actions = await import("../dist/actions.js");
const nlp = await import("../dist/nlp.js");
const { ProviderError } = await import("../dist/providers/http.js");

function mockCtx(userId, chatId = userId) {
  const replies = [];
  return {
    from: { id: userId },
    chat: { id: chatId },
    replies,
    reply: async (text, extra) => {
      replies.push({ text, extra });
      return {};
    },
  };
}

function confirmKey(ctx) {
  const markup = ctx.replies.at(-1).extra.reply_markup;
  return markup.inline_keyboard[0][0].callback_data.replace("confirm:", "");
}

test("redactSecrets strips token shapes, keeps ordinary text", () => {
  const cases = [
    "failed with ghp_1234567890abcdefghijklmnopqrstuv",
    "Authorization: Bearer abcdef0123456789abcdef",
    "token=super-secret-value-123",
    "api_key: 'sk-1234567890abcdefghij'",
    "bot 123456789:AAEabcdefghijklmnopqrstuvwxyz0123456789 leaked",
    "https://user:hunter2@example.com/path",
    "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----",
  ];
  for (const input of cases) {
    const out = shared.redactSecrets(input);
    assert.ok(out.includes("[redacted]"), `expected redaction in: ${input} -> ${out}`);
    assert.ok(!/ghp_|hunter2|super-secret|sk-1234|AAEabc/.test(out), `secret survived: ${out}`);
  }
  // Known exact secret removed wherever it appears.
  assert.equal(shared.redactSecrets("oops my-token-xyz oops", ["my-token-xyz"]), "oops [redacted] oops");
  // Ordinary ids and sentences are untouched.
  assert.equal(shared.redactSecrets("deployment dpl_abc123 ready for owner/my-app"), "deployment dpl_abc123 ready for owner/my-app");
});

test("formatError and auditDetail never carry tokens, audit names the account", () => {
  const err = new ProviderError("401 for ghp_1234567890abcdefghijklmnopqrstuv", 401, "check token=abc123secret");
  const text = shared.formatError(err);
  assert.ok(!text.includes("ghp_") && !text.includes("abc123secret"), text);
  const detail = shared.auditDetail("vercel", "@alice", "deployed with Bearer abcdef0123456789");
  assert.ok(detail.startsWith("vercel/@alice"), detail);
  assert.ok(!detail.includes("abcdef0123456789"), detail);
});

test("checkAccountMatch: match, switch and disconnect verdicts", () => {
  const binding = { provider: "vercel", accountId: "a1", accountLabel: "@alice" };
  assert.equal(shared.checkAccountMatch(binding, { accountId: "a1", label: "@alice" }).ok, true);
  const switched = shared.checkAccountMatch(binding, { accountId: "a2", label: "@bob" });
  assert.equal(switched.ok, false);
  assert.ok(switched.message.includes("@alice") && switched.message.includes("@bob"));
  assert.equal(shared.checkAccountMatch(binding, undefined).ok, false);
  // Provider-only binding (no account captured) never blocks.
  assert.equal(shared.checkAccountMatch({ provider: "vercel" }, undefined).ok, true);
});

test("confirmation refuses after account switch, runs when account matches", async () => {
  storage._resetStorageForTests();
  ratelimit._resetLimits();
  const userId = 777;
  const alice = await store.saveConnection(userId, "vercel", "token-alice", "@alice", "oauth", { mode: "add" });
  const bob = await store.saveConnection(userId, "vercel", "token-bob", "@bob", "oauth", { mode: "add" });
  await store.setActiveAccount(userId, "vercel", alice.accountId);

  let ran = 0;
  let seenBinding;
  let seenArgs;
  shared.registerConfirmAction("vercel.phase2test", async (ctx, args, binding) => {
    ran++;
    seenArgs = args;
    seenBinding = binding;
  });

  // Asked against @alice (active), prompt names her.
  const askCtx = mockCtx(userId);
  await shared.askConfirmAction(askCtx, {
    kind: "vercel.phase2test",
    args: { project: "my-app" },
    question: "Deploy <b>my-app</b>?",
    yesLabel: "Yes",
  });
  assert.ok(askCtx.replies.at(-1).text.includes("@alice"), askCtx.replies.at(-1).text);
  const key = confirmKey(askCtx);

  // Switch active account, then tap Confirm: refused, handler not run.
  await store.setActiveAccount(userId, "vercel", bob.accountId);
  const tapCtx = mockCtx(userId);
  assert.equal(await shared.runConfirm(key, tapCtx), true); // handled
  assert.equal(ran, 0);
  assert.ok(tapCtx.replies.at(-1).text.includes("Not run"), tapCtx.replies.at(-1).text);
  assert.ok(tapCtx.replies.at(-1).text.includes("@bob"));

  // Asked and confirmed against the same (now active) account: runs,
  // binding is passed to the handler and stripped from args.
  const ask2 = mockCtx(userId);
  await shared.askConfirmAction(ask2, {
    kind: "vercel.phase2test",
    args: { project: "my-app" },
    question: "Deploy <b>my-app</b>?",
    yesLabel: "Yes",
  });
  assert.ok(ask2.replies.at(-1).text.includes("@bob"));
  assert.equal(await shared.runConfirm(confirmKey(ask2), mockCtx(userId)), true);
  assert.equal(ran, 1);
  assert.equal(seenBinding.accountId, bob.accountId);
  assert.equal(seenBinding.accountLabel, "@bob");
  assert.equal(seenArgs.__account, undefined);
  assert.equal(seenArgs.project, "my-app");
});

test("type-to-confirm pending flow is account-bound", async () => {
  storage._resetStorageForTests();
  ratelimit._resetLimits();
  const userId = 778;
  const one = await store.saveConnection(userId, "github", "gh-one", "@one", "oauth", { mode: "add" });
  const two = await store.saveConnection(userId, "github", "gh-two", "@two", "oauth", { mode: "add" });
  await store.setActiveAccount(userId, "github", one.accountId);

  let ran = 0;
  shared.registerConfirmAction("gh.phase2delete", async () => {
    ran++;
  });
  const ctx = mockCtx(userId);
  await shared.askTypeConfirm(ctx, {
    kind: "gh.phase2delete",
    args: { repo: "one/my-app" },
    expected: "one/my-app",
    prompt: "Delete <b>one/my-app</b>?",
  });
  assert.ok(ctx.replies.at(-1).text.includes("@one"), ctx.replies.at(-1).text);
  const pending = await store.getPending(userId);
  assert.equal(pending.data.provider, "github");
  assert.equal(pending.data.accountId, one.accountId);
  assert.equal(shared.pendingAccountBinding(pending.data).accountLabel, "@one");

  // bot.ts path: exact text typed, runConfirmAction with pending args.
  await store.setActiveAccount(userId, "github", two.accountId);
  const tapCtx = mockCtx(userId);
  assert.equal(await shared.runConfirmAction("gh.phase2delete", tapCtx, pending.data.args), true);
  assert.equal(ran, 0);
  assert.ok(tapCtx.replies.at(-1).text.includes("Not run"));
});

test("destructive rate limit is isolated per user + provider + account", () => {
  ratelimit._resetLimits();
  for (let i = 0; i < 6; i++) {
    assert.equal(ratelimit.checkDestructiveLimit(900, "vercel", "acct-a").ok, true);
  }
  assert.equal(ratelimit.checkDestructiveLimit(900, "vercel", "acct-a").ok, false);
  // Another account, another provider, another user: unaffected.
  assert.equal(ratelimit.checkDestructiveLimit(900, "vercel", "acct-b").ok, true);
  assert.equal(ratelimit.checkDestructiveLimit(900, "github", "acct-a").ok, true);
  assert.equal(ratelimit.checkDestructiveLimit(901, "vercel", "acct-a").ok, true);
  assert.notEqual(
    ratelimit.rateLimitKey(900, "destructive", ratelimit.accountScope("vercel", "acct-a")),
    ratelimit.rateLimitKey(900, "destructive", ratelimit.accountScope("vercel", "acct-b"))
  );
  ratelimit._resetLimits();
});

test("action registry integrity and arg validation", () => {
  assert.deepEqual(actions.validateRegistry(), []);
  const names = actions.ACTIONS.map((a) => a.name);
  assert.equal(new Set(names).size, names.length, "action names must be unique");
  for (const a of actions.ACTIONS) {
    assert.ok(a.description.length > 10, `${a.name} needs a real description`);
    assert.ok(Array.isArray(a.args), `${a.name} args schema`);
    if (a.destructive) assert.notEqual(a.confirm, "none", `${a.name} destructive must confirm`);
    if (a.provider === "cloudflare") assert.equal(a.gatedBy, "ENABLE_CLOUDFLARE", a.name);
    if (a.provider === "render") assert.equal(a.gatedBy, "ENABLE_RENDER", a.name);
  }
  // Phase-2 surface is present.
  for (const name of [
    "vercel.preview_deploy",
    "cloudflare.workers",
    "render.service_scale",
    "tandem.account_use",
    "tandem.notifications",
  ]) {
    assert.ok(actions.actionByName(name), `missing ${name}`);
    assert.equal(actions.actionByName(name).phase2, true, name);
  }
  assert.equal(actions.isDestructive("vercel.deploy"), true);
  assert.equal(actions.isDestructive("vercel.projects"), false);
  assert.equal(actions.isDestructive("nope.unknown"), true, "unknown actions fail safe");

  assert.deepEqual(actions.validateActionArgs("render.service_scale", { service: "api", instances: 3 }), []);
  assert.ok(actions.validateActionArgs("render.service_scale", { service: "api" }).length > 0);
  assert.ok(actions.validateActionArgs("render.service_scale", { service: "api", instances: "3" }).length > 0);
  assert.ok(actions.validateActionArgs("tandem.notifications", { toggle: "maybe" }).length > 0);
  assert.ok(actions.validateActionArgs("vercel.projects", { bogus: 1 }).length > 0);
  assert.ok(actions.validateActionArgs("nope.unknown", {}).length > 0);
});

test("nlp phase-2 phrases map to commands, destructive ones confirm", () => {
  const preview = nlp.parse("preview deploy my-app from branch feat-x");
  assert.equal(preview.command, "deploy");
  assert.deepEqual(preview.args, ["my-app", "preview", "feat-x"]);
  assert.equal(preview.action, "vercel.preview_deploy");
  assert.deepEqual(nlp.parse("deploy my-app to preview").args, ["my-app", "preview", "main"]);
  // Production phrasing still goes to production deploy, never preview.
  assert.equal(nlp.parse("deploy my-app to vercel").command, "deploy");

  assert.deepEqual(nlp.parse("notifications off").args, ["off"]);
  assert.equal(nlp.parse("turn notifications on").command, "notifications");
  assert.equal(nlp.parse("digest off").command, "digest");
  assert.equal(nlp.parse("list my accounts").command, "connections");
  assert.deepEqual(nlp.parse("list github accounts").args, ["github"]);

  const switchAccount = nlp.parse("switch github account to @alice");
  assert.equal(switchAccount.command, "account-use");
  assert.equal(switchAccount.requiresConfirm, true);

  const workers = nlp.parse("list my workers");
  assert.equal(workers.command, "workers");
  assert.equal(workers.heldBackProvider, "cloudflare");
  assert.equal(workers.comingSoon, true); // ENABLE_CLOUDFLARE unset
  const workerDeploy = nlp.parse("deploy worker api");
  assert.notEqual(workerDeploy?.confidence, "exact"); // no worker deploy handler yet, must not pretend

  const scale = nlp.parse("scale service api to 3 instances");
  assert.equal(scale.command, "scale");
  assert.deepEqual(scale.args, ["api", "3"]);
  assert.equal(scale.requiresConfirm, true);
  assert.equal(scale.heldBackProvider, "render");
  assert.equal(nlp.parse("suspend service api").requiresConfirm, true);
  assert.equal(nlp.parse("resume api").command, "resume");

  assert.equal(nlp.parse("watch owner/my-app").command, "watch");
  assert.equal(nlp.parse("stop watching owner/my-app").command, "unwatch");
  assert.equal(nlp.parse("show env vars for my-app").command, "env");

  // Bare/ambiguous phrases still never execute.
  assert.notEqual(nlp.parse("scale")?.confidence, "exact");
  assert.notEqual(nlp.parse("preview")?.confidence, "exact");
  assert.notEqual(nlp.parse("worker")?.confidence, "exact");
});
