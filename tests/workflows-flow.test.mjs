// Regression tests for the 2027-01-01 flow fixes: workflows,
// monitoring, NLP. Run: node --test tests/workflows-flow.test.mjs
// (build dist/ first with tsc -p tsconfig.build.json). No network.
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
delete process.env.ENABLE_CLOUDFLARE;
delete process.env.ENABLE_RENDER;

import test from "node:test";
import assert from "node:assert/strict";

const nlp = await import("../dist/nlp.js");
const wf = await import("../dist/workflows.js");
const monitoring = await import("../dist/commands/monitoring.js");
const storage = await import("../dist/storage.js");
const store = await import("../dist/store.js");

// ── NLP ─────────────────────────────────────────────────────────────

test("nlp: bare clear never purges; cache context + domain required", () => {
  assert.notEqual(nlp.parse("clear")?.command, "purge");
  assert.notEqual(nlp.parse("clear the cache")?.confidence, "exact");
  const purge = nlp.parse("clear the cache for example.com");
  assert.equal(purge.command, "purge");
  assert.deepEqual(purge.args, ["example.com"]);
  assert.match(purge.echo, /confirm/);
  assert.equal(purge.comingSoon, true, "cloudflare disabled by default");
});

test("nlp: weak cues use word boundaries (starting is not star)", () => {
  const r = nlp.parse("starting my day now");
  assert.ok(!r || r.confidence !== "exact");
  assert.ok(!r || !r.echo.includes("star owner"));
  assert.notEqual(nlp.parse("restarting things")?.confidence, "exact");
});

test("nlp: trailing punctuation does not break exact matches", () => {
  assert.equal(nlp.parse("list my repos?")?.command, "repos");
  assert.equal(nlp.parse("list my repos!")?.confidence, "exact");
  assert.equal(nlp.parse("help?")?.command, "help");
  // Comment text keeps its own punctuation.
  const c = nlp.parse("comment on pr 3 in octo/app looks good.");
  assert.equal(c.args[3], "looks good.");
});

test("nlp: activity timeframe is parsed and passed through", () => {
  assert.deepEqual(nlp.parse("activity in the last 24h").args, ["24h"]);
  assert.deepEqual(nlp.parse("my activity in the last 2 days").args, ["2d"]);
  assert.deepEqual(nlp.parse("activity today").args, ["24h"]);
  assert.deepEqual(nlp.parse("activity").args, []);
});

test("nlp: run health check / run diagnose map to diagnose workflow", () => {
  for (const phrase of ["run health check", "run diagnose", "health check", "run morning brief"]) {
    const r = nlp.parse(phrase);
    assert.equal(r.command, "run", phrase);
    assert.equal(r.confidence, "exact", phrase);
  }
  assert.deepEqual(nlp.parse("run health check").args, ["diagnose"]);
  assert.deepEqual(nlp.parse("run diagnose").args, ["diagnose"]);
  assert.deepEqual(nlp.parse("run ship-it my-app").args, ["ship-it", "my-app"]);
});

test("nlp: greedy search/run need a real object", () => {
  for (const phrase of ["search", "search for", "search anything", "run", "run something", "run the thing"]) {
    const r = nlp.parse(phrase);
    assert.ok(!r || r.confidence !== "exact", `${phrase} must not exact-execute`);
  }
  assert.equal(nlp.parse("search for tandem bot")?.command, "search");
  assert.equal(nlp.parse("deploy it")?.confidence, "likely");
  assert.notEqual(nlp.parse("projects")?.confidence, "exact");
  assert.equal(nlp.parse("list my projects")?.command, "projects");
});

test("nlp: public writes require confirmation", () => {
  for (const phrase of [
    "star octo/app",
    "fork octo/app",
    "comment on pr 3 in octo/app ship it",
    "comment on issue 3 in octo/app confirmed",
  ]) {
    const r = nlp.parse(phrase);
    assert.equal(r.confidence, "exact", phrase);
    assert.equal(r.requiresConfirm, true, phrase);
    assert.match(r.echo, /confirm/, phrase);
  }
});

test("nlp: reopen echoes confirmation (handler confirms)", () => {
  for (const phrase of ["reopen pr 3 in octo/app", "reopen issue 3 in octo/app", "close pr 3 in octo/app"]) {
    const r = nlp.parse(phrase);
    assert.equal(r.confidence, "exact", phrase);
    assert.match(r.echo, /confirm/, phrase);
  }
});

test("nlp: deploy echo states defaults before confirm", () => {
  const r = nlp.parse("deploy my-app");
  assert.deepEqual(r.args, ["vercel", "my-app", "main"]);
  assert.match(r.echo, /Vercel \(default\)/);
  assert.match(r.echo, /main \(default\)/);
  const explicit = nlp.parse("deploy my-app to vercel from dev");
  assert.doesNotMatch(explicit.echo, /default/);
});

test("nlp: held-back phrases check providerEnabled", () => {
  delete process.env.ENABLE_CLOUDFLARE;
  delete process.env.ENABLE_RENDER;
  for (const [phrase, provider] of [
    ["list zones", "cloudflare"],
    ["list dns for example.com", "cloudflare"],
    ["purge cache for example.com", "cloudflare"],
    ["list services", "render"],
    ["restart api", "render"],
  ]) {
    const r = nlp.parse(phrase);
    assert.equal(r.heldBackProvider, provider, phrase);
    assert.equal(r.comingSoon, true, phrase);
    assert.match(r.echo, /switched off|coming soon/, phrase);
  }
  process.env.ENABLE_CLOUDFLARE = "true";
  process.env.ENABLE_RENDER = "true";
  try {
    const zones = nlp.parse("list zones");
    assert.equal(zones.command, "zones");
    assert.equal(zones.comingSoon, false);
    assert.doesNotMatch(zones.echo, /switched off|coming soon/);
    assert.equal(nlp.parse("restart api").comingSoon, false);
  } finally {
    delete process.env.ENABLE_CLOUDFLARE;
    delete process.env.ENABLE_RENDER;
  }
});

// ── Workflow preflight validation ───────────────────────────────────

test("workflow args: site-launch domain required and validated pre-creation", () => {
  assert.equal(wf.validateWorkflowArgs("site-launch", ["my-app"]).ok, false);
  assert.equal(wf.validateWorkflowArgs("site-launch", ["my-app", "not a domain"]).ok, false);
  assert.equal(wf.validateWorkflowArgs("site-launch", ["my-app", "https://example.com"]).ok, false);
  assert.equal(wf.validateWorkflowArgs("site-launch", ["my-app", "example"]).ok, false);
  const ok = wf.validateWorkflowArgs("site-launch", ["my-app", "WWW.Example.COM"]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.args, ["my-app", "www.example.com"]);
});

test("workflow args: ship-it name and visibility validated, defaults filled", () => {
  assert.equal(wf.validateWorkflowArgs("ship-it", []).ok, false);
  assert.equal(wf.validateWorkflowArgs("ship-it", ["-bad"]).ok, false);
  assert.equal(wf.validateWorkflowArgs("ship-it", ["my/app"]).ok, false);
  assert.equal(wf.validateWorkflowArgs("ship-it", ["my-app", "hidden"]).ok, false);
  assert.deepEqual(wf.validateWorkflowArgs("ship-it", ["my-app"]).args, ["my-app", "private"]);
  assert.deepEqual(wf.validateWorkflowArgs("ship-it", ["my-app", "public"]).args, ["my-app", "public"]);
  assert.equal(wf.validateWorkflowArgs("diagnose", ["extra"]).ok, false);
  assert.equal(wf.validateWorkflowArgs("diagnose", []).ok, true);
});

test("workflow plan shows every mutating step before confirmation", () => {
  const ship = wf.workflowPlan("ship-it", ["my-app"]).join("\n");
  assert.match(ship, /GitHub repo "my-app" \(private/);
  assert.match(ship, /Vercel project/);
  assert.match(ship, /production/);
  assert.match(ship, /No rollback/);
  const site = wf.workflowPlan("site-launch", ["my-app", "example.com"]).join("\n");
  assert.match(site, /attach domain example\.com/);
  assert.match(site, /A record example\.com/);
  const sub = wf.workflowPlan("site-launch", ["my-app", "www.example.com"]).join("\n");
  assert.match(sub, /CNAME record www\.example\.com/);
});

test("runWorkflow rejects invalid args before creating a task", async () => {
  storage._resetStorageForTests();
  const site = wf.findWorkflow("site-launch");
  await assert.rejects(
    wf.runWorkflow(site, { userId: 9, args: ["my-app"], conn: async () => null, note: () => {} }),
    /domain is required/
  );
  assert.equal((await store.listTasks(9, 10)).length, 0, "no task created for invalid args");
});

test("findWorkflow resolves health-check aliases", () => {
  assert.equal(wf.findWorkflow("health check").id, "diagnose");
  assert.equal(wf.findWorkflow("health-check").id, "diagnose");
  assert.equal(wf.findWorkflow("morning brief").id, "morning");
  assert.equal(wf.findWorkflow("ship it").id, "ship-it");
});

// ── Stuck tasks ─────────────────────────────────────────────────────

function task(overrides = {}) {
  const now = Date.now();
  return {
    id: "t1",
    workflow: "ship-it",
    args: ["my-app"],
    status: "running",
    steps: [
      { label: "Create GitHub repo", status: "done", detail: "repo octo/my-app" },
      { label: "Deploy", status: "running" },
      { label: "Verify", status: "pending" },
    ],
    createdAt: new Date(now - 3600_000).toISOString(),
    updatedAt: new Date(now - 3600_000).toISOString(),
    ...overrides,
  };
}

test("stuck task renders as stuck and reaper marks it failed", async () => {
  const stuck = task();
  assert.equal(wf.isTaskStuck(stuck), true);
  assert.match(wf.renderTask(stuck), /stuck/);
  const marked = wf.markStuckTask(stuck);
  assert.equal(marked.status, "failed");
  assert.equal(marked.steps[1].status, "failed");
  assert.match(marked.steps[1].detail, /stuck/);
  assert.equal(marked.steps[2].status, "skipped");

  const fresh = task({ updatedAt: new Date().toISOString() });
  assert.equal(wf.isTaskStuck(fresh), false);
  assert.equal(wf.markStuckTask(fresh), fresh);

  storage._resetStorageForTests();
  await store.saveTask(11, stuck);
  const reaped = await wf.reapStuckTasks(11, await store.listTasks(11, 10));
  assert.equal(reaped[0].status, "failed");
  assert.equal((await store.listTasks(11, 10))[0].status, "failed", "reaped state persisted");
});

// ── Alert/watch matching ────────────────────────────────────────────

test("notification needs BOTH watch filter and alert rule", () => {
  // The reported bug: watch push-only + alert issues notified on issues.
  assert.equal(
    monitoring.notificationMatches({ watchEvents: ["push"], alertEvents: ["issues"], event: "issues" }),
    false
  );
  assert.equal(
    monitoring.notificationMatches({ watchEvents: ["push"], alertEvents: ["push"], event: "push" }),
    true
  );
  assert.equal(
    monitoring.notificationMatches({ watchEvents: [], alertEvents: ["issues"], event: "issues" }),
    true,
    "empty watch filter means all events"
  );
  assert.equal(
    monitoring.notificationMatches({ watchEvents: ["*"], alertEvents: ["*"], event: "release" }),
    true
  );
  assert.equal(
    monitoring.notificationMatches({ watchEvents: null, alertEvents: ["push"], event: "push" }),
    false,
    "alert without watch never fires"
  );
  assert.equal(monitoring.watchMatchesEvent(["push"], "issues"), false);
  assert.equal(monitoring.alertMatchesEvent("*", "push"), true);
});

test("activity args parse limit and timeframe; window filter is exact", () => {
  assert.deepEqual(monitoring.parseActivityArgs([]), { limit: 10, windowHours: null });
  assert.deepEqual(monitoring.parseActivityArgs(["5"]), { limit: 5, windowHours: null });
  assert.deepEqual(monitoring.parseActivityArgs(["24h"]), { limit: 20, windowHours: 24 });
  assert.deepEqual(monitoring.parseActivityArgs(["7d"]), { limit: 20, windowHours: 168 });
  const now = Date.now();
  const rows = [
    { createdAt: new Date(now - 3600_000).toISOString() },
    { createdAt: new Date(now - 48 * 3600_000).toISOString() },
  ];
  assert.equal(monitoring.filterActivityWindow(rows, 24, now).length, 1);
  assert.equal(monitoring.filterActivityWindow(rows, 72, now).length, 2);
});
