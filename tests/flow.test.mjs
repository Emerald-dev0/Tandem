// Flow/nav regression tests. Run: npm test (builds dist/ first).
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:fake-token-for-tests-only-000000";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
delete process.env.DATABASE_URL;
delete process.env.ENABLE_CLOUDFLARE;
delete process.env.ENABLE_RENDER;

import test from "node:test";
import assert from "node:assert/strict";

const shared = await import("../dist/commands/shared.js");
const store = await import("../dist/store.js");
const storage = await import("../dist/storage.js");
const bot = await import("../dist/bot.js");
const keyboards = await import("../dist/keyboards.js");

test("parseArgs honours quotes for values with spaces", () => {
  assert.deepEqual(
    shared.parseArgs('example.com TXT @ "v=spf1 include:x ~all"'),
    ["example.com", "TXT", "@", "v=spf1 include:x ~all"]
  );
  assert.deepEqual(shared.parseArgs("repo 'my desc' public"), ["repo", "my desc", "public"]);
  assert.deepEqual(shared.parseArgs("  a   b  "), ["a", "b"]);
});

test("chunkHtml never slices inside a tag and reopens open tags", () => {
  const line = `<b>${"word ".repeat(60)}</b> tail`;
  const text = Array.from({ length: 30 }, () => line).join("\n");
  const chunks = shared.chunkHtml(text, 500);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.length <= 560, `chunk too long: ${c.length}`);
    // No dangling partial tag at either end.
    assert.ok(!/<[a-zA-Z]*$/.test(c), c.slice(-40));
    const opens = (c.match(/<b>/g) ?? []).length;
    const closes = (c.match(/<\/b>/g) ?? []).length;
    assert.equal(opens, closes, "tags balanced per chunk");
  }
});

test("persisted confirmation runs once, only for owner and chat", async () => {
  storage._resetStorageForTests();
  let ran = 0;
  shared.registerConfirmAction("test.act", async (_ctx, args) => {
    ran += Number(args.n ?? 0);
  });
  const replies = [];
  const ctx = {
    from: { id: 42 },
    chat: { id: 42 },
    reply: async (text, extra) => { replies.push({ text, extra }); },
  };
  await shared.askConfirmAction(ctx, {
    kind: "test.act",
    args: { n: 3 },
    question: "Do it?",
    yesLabel: "Yes",
  });
  const markup = JSON.stringify(replies[0].extra);
  const id = markup.match(/confirm:([a-f0-9]+)/)[1];
  // Wrong user cannot spend it, and the attempt consumes it.
  assert.equal(await shared.runConfirm(id, { from: { id: 99 }, chat: { id: 99 } }), false);
  assert.equal(ran, 0);
  assert.equal(await shared.runConfirm(id, ctx), false);
  // Fresh one runs exactly once.
  await shared.askConfirmAction(ctx, { kind: "test.act", args: { n: 3 }, question: "Again?", yesLabel: "Yes" });
  const id2 = JSON.stringify(replies[1].extra).match(/confirm:([a-f0-9]+)/)[1];
  assert.equal(await shared.runConfirm(id2, ctx), true);
  assert.equal(ran, 3);
  assert.equal(await shared.runConfirm(id2, ctx), false);
  assert.equal(ran, 3);
});

test("pending state expires after 10 minutes", async () => {
  storage._resetStorageForTests();
  await store.setPending(7, { kind: "token:github", startedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() });
  assert.equal(await store.getPending(7), undefined);
  await store.setPending(7, { kind: "token:github", startedAt: new Date().toISOString() });
  assert.equal((await store.getPending(7)).kind, "token:github");
});

test("command menu hides held-back providers, help uses underscores", () => {
  const cmds = bot.botCommands().map((c) => c.command);
  assert.ok(!cmds.includes("zones") && !cmds.includes("dns") && !cmds.includes("services"));
  assert.ok(cmds.includes("repos") && cmds.includes("deploy"));
  const help = bot.helpText();
  assert.ok(!/\/[a-z]+-[a-z]/.test(help), "no hyphenated commands in help");
  assert.ok(help.includes("Coming soon"));
});

test("connect-done keyboard leads with provider next action", () => {
  const gh = JSON.stringify(keyboards.connectDoneKeyboard("github"));
  assert.ok(gh.includes("github:repos"));
  const vc = JSON.stringify(keyboards.connectDoneKeyboard("vercel"));
  assert.ok(vc.includes("deploy:vercel"));
  const home = JSON.stringify(keyboards.homeKeyboard(["github"]));
  assert.ok(home.includes("nav:github"));
  assert.ok(home.includes("connect:vercel"));
});

test("settings default to notifications and digest off", async () => {
  storage._resetStorageForTests();
  const s = await store.getSettings(123);
  assert.equal(s.digestEnabled, false);
  assert.equal(s.notificationsEnabled, false);
});
