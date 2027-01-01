// GitHub flow regression tests (2027-01-01 analysis fixes).
// Run after building dist/:  npx tsc -p tsconfig.build.json &&
//   node --test tests/github-flow.test.mjs
// Pure logic only — no network, no Telegram. Env pinned like
// tests/security.test.mjs so module imports stay inert.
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

const gh = await import("../dist/providers/github.js");
const cmds = await import("../dist/commands/github.js");
const { parseArgs } = await import("../dist/commands/shared.js");

// ── Token selection (App user token vs installation token) ─────────

test("PAT/OAuth tokens act as the user in both contexts", () => {
  for (const authType of ["pat", "oauth"]) {
    assert.deepEqual(gh.selectGithubTokenSource({ authType, token: "tok" }, "user"), {
      kind: "bearer", token: "tok",
    });
    assert.deepEqual(gh.selectGithubTokenSource({ authType, token: "tok" }, "repo"), {
      kind: "bearer", token: "tok",
    });
  }
});

test("app_install with userToken: user context uses it, repo context mints", () => {
  const conn = {
    authType: "app_install",
    token: JSON.stringify({ installationId: 42, userToken: "user-tok" }),
  };
  assert.deepEqual(gh.selectGithubTokenSource(conn, "user"), { kind: "bearer", token: "user-tok" });
  assert.deepEqual(gh.selectGithubTokenSource(conn, "repo"), { kind: "installation", installationId: 42 });
});

test("app_install without userToken: user context fails honestly, repo still works", async () => {
  const conn = { authType: "app_install", token: JSON.stringify({ installationId: 42 }) };
  assert.deepEqual(gh.selectGithubTokenSource(conn, "user"), {
    kind: "missing-user-token", installationId: 42,
  });
  assert.deepEqual(gh.selectGithubTokenSource(conn, "repo"), { kind: "installation", installationId: 42 });
  await assert.rejects(
    () => gh.githubAccessToken(conn, "user"),
    /no user authorization token/
  );
});

test("malformed app_install blobs are rejected, not minted", () => {
  assert.equal(gh.selectGithubTokenSource({ authType: "app_install", token: "nope" }, "repo").kind, "malformed");
  assert.equal(
    gh.selectGithubTokenSource({ authType: "app_install", token: JSON.stringify({ userToken: "x" }) }, "user").kind,
    "malformed"
  );
});

// ── Scope probe evaluation ──────────────────────────────────────────

test("scope probe: full scopes, missing scopes, unknown scopes", () => {
  const full = gh.evaluateGithubScopes("repo, workflow, read:org, read:user");
  assert.equal(full.known, true);
  assert.deepEqual(full.missing, []);

  const thin = gh.evaluateGithubScopes("public_repo, read:user");
  assert.equal(thin.known, true);
  assert.deepEqual(thin.missing, ["repo", "workflow"]);
  assert.match(thin.note, /missing the repo \+ workflow/);

  const noWorkflow = gh.evaluateGithubScopes("repo");
  assert.deepEqual(noWorkflow.missing, ["workflow"]);

  for (const header of [null, undefined, ""]) {
    const unknown = gh.evaluateGithubScopes(header);
    assert.equal(unknown.known, false);
    assert.deepEqual(unknown.missing, []);
    assert.match(unknown.note, /fine-grained PATs and GitHub App tokens/);
  }
});

// ── create_repo parsing ─────────────────────────────────────────────

test("create_repo: only explicit public/private is consumed", () => {
  assert.deepEqual(cmds.parseCreateRepoArgs(["my-app"]), {
    name: "my-app", isPrivate: true, description: undefined,
  });
  assert.deepEqual(cmds.parseCreateRepoArgs(["my-app", "public", "hello", "world"]), {
    name: "my-app", isPrivate: false, description: "hello world",
  });
  assert.deepEqual(cmds.parseCreateRepoArgs(["my-app", "PRIVATE", "secret", "stuff"]), {
    name: "my-app", isPrivate: true, description: "secret stuff",
  });
  // Description words are not eaten as visibility.
  assert.deepEqual(cmds.parseCreateRepoArgs(["my-app", "my", "cool", "app"]), {
    name: "my-app", isPrivate: true, description: "my cool app",
  });
  assert.deepEqual(cmds.parseCreateRepoArgs(["my-app", "publicity", "tool"]), {
    name: "my-app", isPrivate: true, description: "publicity tool",
  });
  assert.equal(cmds.parseCreateRepoArgs([]).name, undefined);
});

// ── Workflow arg order + resolution ─────────────────────────────────

test("workflow args: both list orders and run forms parse", () => {
  assert.deepEqual(cmds.parseWorkflowArgs(["octo/app"]), { kind: "list", full: "octo/app" });
  assert.deepEqual(cmds.parseWorkflowArgs(["list", "octo/app"]), { kind: "list", full: "octo/app" });
  assert.deepEqual(cmds.parseWorkflowArgs(["octo/app", "list"]), { kind: "list", full: "octo/app" });
  assert.deepEqual(cmds.parseWorkflowArgs(["run", "octo/app", "ci.yml", "main"]), {
    kind: "run", full: "octo/app", workflow: "ci.yml", ref: "main",
  });
  assert.deepEqual(cmds.parseWorkflowArgs(["octo/app", "run", "CI Build"]), {
    kind: "run", full: "octo/app", workflow: "CI Build", ref: undefined,
  });
  assert.equal(cmds.parseWorkflowArgs([]).kind, "usage");
  assert.equal(cmds.parseWorkflowArgs(["run", "octo/app"]).kind, "usage");
});

test("workflow dispatch ref: id/filename direct, name needs resolution", () => {
  assert.equal(gh.workflowDispatchRef("12345"), "12345");
  assert.equal(gh.workflowDispatchRef("ci.yml"), "ci.yml");
  assert.equal(gh.workflowDispatchRef(".github/workflows/deploy.yaml"), "deploy.yaml");
  assert.equal(gh.workflowDispatchRef("CI Build"), null);

  const workflows = [
    { id: 1, name: "CI Build", state: "active", path: ".github/workflows/ci.yml" },
    { id: 2, name: "Deploy", state: "active", path: ".github/workflows/deploy.yml" },
    { id: 3, name: "Deploy", state: "disabled_manually", path: ".github/workflows/deploy2.yml" },
  ];
  assert.equal(gh.resolveWorkflowRef(workflows, "ci build").workflow.id, 1);
  assert.equal(gh.resolveWorkflowRef(workflows, "ci.yml").workflow.id, 1);
  assert.equal(gh.resolveWorkflowRef(workflows, "2").workflow.name, "Deploy");
  assert.equal(gh.resolveWorkflowRef(workflows, "Deploy").status, "ambiguous");
  assert.equal(gh.resolveWorkflowRef(workflows, "Nope").status, "not-found");
});

// ── Mergeable / checks rendering ────────────────────────────────────

test("mergeable null renders unknown, never yes", () => {
  assert.equal(cmds.mergeableLabel(true), "yes");
  assert.match(cmds.mergeableLabel(false), /^no/);
  assert.match(cmds.mergeableLabel(null), /^unknown/);
  assert.match(cmds.mergeableLabel(undefined), /^unknown/);
});

test("checks summary counts passed/failed/pending", () => {
  const summary = gh.summarizeChecks([
    { status: "completed", conclusion: "success" },
    { status: "completed", conclusion: "skipped" },
    { status: "completed", conclusion: "failure" },
    { status: "in_progress", conclusion: null },
    { status: "queued", conclusion: null },
  ]);
  assert.deepEqual(summary, { total: 5, passed: 2, failed: 1, pending: 2 });
  assert.match(cmds.checksLabel(summary), /2 passed, 1 failed, 2 pending \(of 5\)/);
  assert.equal(cmds.checksLabel(null), "unknown");
  assert.equal(cmds.checksLabel({ total: 0, passed: 0, failed: 0, pending: 0 }), "none reported");
});

// ── Quoted args (commit message/content, descriptions) ──────────────

test("parseArgs keeps quoted multi-word values together", () => {
  assert.deepEqual(
    parseArgs('/commit octo/app README.md "update the readme" "# Hello world"'),
    ["/commit", "octo/app", "README.md", "update the readme", "# Hello world"]
  );
  assert.deepEqual(parseArgs("/create_repo my-app public 'my cool app'"), [
    "/create_repo", "my-app", "public", "my cool app",
  ]);
});
