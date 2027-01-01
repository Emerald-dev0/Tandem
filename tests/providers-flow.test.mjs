// Provider flow regression tests (Vercel/Cloudflare/Render fixes).
// Run after building dist/:  tsc -p tsconfig.build.json && node --test tests/providers-flow.test.mjs
// Pure helpers only — no network, no Telegram.
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:test-token";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.VERCEL_TEAM_ID;

import test from "node:test";
import assert from "node:assert/strict";

const vcCmd = await import("../dist/commands/vercel.js");
const cfCmd = await import("../dist/commands/cloudflare.js");
const rdCmd = await import("../dist/commands/render.js");
const vc = await import("../dist/providers/vercel.js");
const { parseArgs } = await import("../dist/commands/shared.js");

test("choosePromoteAlias prefers custom apex over vercel.app and www", () => {
  assert.equal(
    vcCmd.choosePromoteAlias(["my-app.vercel.app", "www.example.com", "example.com"], "my-app"),
    "example.com"
  );
  assert.equal(vcCmd.choosePromoteAlias(["https://www.example.com/"], "my-app"), "www.example.com");
});

test("choosePromoteAlias picks production vercel.app, never deployment/branch hosts", () => {
  assert.equal(
    vcCmd.choosePromoteAlias(
      ["my-app-abc12345-team.vercel.app", "my-app-git-main-team.vercel.app", "my-app.vercel.app"],
      "my-app"
    ),
    "my-app.vercel.app"
  );
  // Team production alias beats deployment hosts.
  assert.equal(
    vcCmd.choosePromoteAlias(["my-app-abc12345-team.vercel.app", "my-app-team.vercel.app"], "my-app"),
    "my-app-team.vercel.app"
  );
  // Only deployment/branch hosts: refuse rather than promote onto them.
  assert.equal(
    vcCmd.choosePromoteAlias(["my-app-abc12345-team.vercel.app", "my-app-git-main-team.vercel.app"], "my-app"),
    undefined
  );
  assert.equal(vcCmd.choosePromoteAlias([], "my-app"), undefined);
});

const envVars = [
  { id: "env_prod", key: "API_KEY", target: ["production"] },
  { id: "env_prev", key: "API_KEY", target: ["preview"] },
  { id: "env_other", key: "OTHER", target: ["production", "preview"] },
];

test("resolveEnvRemoval never first-matches a multi-target key", () => {
  assert.equal(vcCmd.resolveEnvRemoval(envVars, "API_KEY").kind, "many");
  assert.equal(vcCmd.resolveEnvRemoval(envVars, "API_KEY", "preview").matches[0].id, "env_prev");
  assert.equal(vcCmd.resolveEnvRemoval(envVars, "env_prod").matches[0].id, "env_prod");
  assert.equal(vcCmd.resolveEnvRemoval(envVars, "OTHER").kind, "one");
  assert.equal(vcCmd.resolveEnvRemoval(envVars, "MISSING").kind, "none");
  assert.equal(vcCmd.resolveEnvRemoval(envVars, "API_KEY", "development").kind, "none");
});

test("parseDomainsArgs is explicit, no fallthrough", () => {
  assert.deepEqual(vcCmd.parseDomainsArgs(["my-app"]), { action: "list", project: "my-app" });
  assert.deepEqual(vcCmd.parseDomainsArgs(["add", "my-app", "Example.COM"]), {
    action: "add",
    project: "my-app",
    domain: "example.com",
  });
  assert.deepEqual(vcCmd.parseDomainsArgs(["remove", "my-app", "example.com"]), {
    action: "remove",
    project: "my-app",
    domain: "example.com",
  });
  assert.equal(vcCmd.parseDomainsArgs([]).action, "error");
  assert.equal(vcCmd.parseDomainsArgs(["add", "my-app"]).action, "error");
  assert.equal(vcCmd.parseDomainsArgs(["add"]).action, "error");
  assert.equal(vcCmd.parseDomainsArgs(["my-app", "example.com"]).action, "error");
  assert.equal(vcCmd.parseDomainsArgs(["add", "my-app", "not a domain"]).action, "error");
  assert.equal(vcCmd.parseDomainsArgs(["bogus", "my-app", "example.com", "extra"]).action, "error");
});

test("vercel team identity encoding round-trips", () => {
  assert.equal(vc.encodeVercelIdentity("@daniel", "team_abc"), "@daniel [team:team_abc]");
  assert.equal(vc.encodeVercelIdentity("@daniel [team:team_old]", null), "@daniel [team:personal]");
  assert.deepEqual(vc.parseVercelIdentity("@daniel [team:team_abc]"), { display: "@daniel", teamId: "team_abc" });
  assert.deepEqual(vc.parseVercelIdentity("@daniel [team:personal]"), { display: "@daniel", teamId: null });
  assert.deepEqual(vc.parseVercelIdentity("@daniel"), { display: "@daniel", teamId: undefined });
  assert.deepEqual(vc.vercelScopeFromIdentity("@daniel [team:team_abc]"), { teamId: "team_abc" });
  assert.deepEqual(vc.vercelScopeFromIdentity("@daniel [team:personal]"), { teamId: null });
  assert.deepEqual(vc.vercelScopeFromIdentity("@daniel"), {});
});

const dnsRecords = [
  { id: "aaaa1111bbbb2222", type: "A", name: "app.example.com", content: "203.0.113.7", proxied: false, ttl: 1 },
  { id: "aaaa9999cccc3333", type: "TXT", name: "example.com", content: "v=spf1 ~all", proxied: false, ttl: 1 },
  { id: "dddd4444eeee5555", type: "MX", name: "example.com", content: "mail.example.com", proxied: false, ttl: 1 },
];

test("matchDnsRecords detects ambiguous prefixes", () => {
  assert.equal(cfCmd.matchDnsRecords(dnsRecords, "aaaa").kind, "many");
  assert.equal(cfCmd.matchDnsRecords(dnsRecords, "aaaa1111").matches[0].type, "A");
  assert.equal(cfCmd.matchDnsRecords(dnsRecords, "AAAA9999CCCC3333").kind, "one"); // exact, case-insensitive
  assert.equal(cfCmd.matchDnsRecords(dnsRecords, "zzzz").kind, "none");
  assert.equal(cfCmd.matchDnsRecords(dnsRecords, "").kind, "none");
});

test("quoted TXT/MX content survives parseArgs + splitDnsContent", () => {
  const args = parseArgs('/dns-add example.com TXT @ "v=spf1 include:_spf.example.com ~all"').slice(1);
  assert.deepEqual(args, ["example.com", "TXT", "@", "v=spf1 include:_spf.example.com ~all"]);
  assert.deepEqual(cfCmd.splitDnsContent(args.slice(3)), {
    content: "v=spf1 include:_spf.example.com ~all",
    proxied: false,
  });
  // Unquoted multi-word content joins; trailing proxied peels off.
  assert.deepEqual(cfCmd.splitDnsContent(["10", "mail.example.com"]), {
    content: "10 mail.example.com",
    proxied: false,
  });
  assert.deepEqual(cfCmd.splitDnsContent(["app.example.com", "proxied"]), {
    content: "app.example.com",
    proxied: true,
  });
  assert.deepEqual(cfCmd.splitDnsContent(["proxied"]), { content: "proxied", proxied: false });
});

test("resolveService: id wins, duplicate names are ambiguous", () => {
  const services = [
    { id: "srv-1", name: "api", type: "web_service" },
    { id: "srv-2", name: "api", type: "worker" },
    { id: "srv-3", name: "web", type: "web_service" },
  ];
  assert.equal(rdCmd.resolveService(services, "srv-2").matches[0].type, "worker");
  assert.equal(rdCmd.resolveService(services, "api").kind, "many");
  assert.equal(rdCmd.resolveService(services, "WEB").matches[0].id, "srv-3");
  assert.equal(rdCmd.resolveService(services, "nope").kind, "none");
});
