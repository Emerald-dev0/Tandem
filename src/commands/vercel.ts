/**
 * Vercel commands — projects, deployments, env vars, domains, logs,
 * aliases, settings/protection, rollback.
 *
 * Multi-account: every command acts on the ACTIVE Vercel account only,
 * labels it in headers/confirmations, and binds confirmations to that
 * accountId (args carry accountId + accountLabel + teamId; the confirmed
 * run executes on that account even if the active account changed).
 * Team scope is stored per account (teamId/teamSlug), never global.
 *
 * Tap-to-act callback prefixes registered here:
 *   vc:dep:<deploymentId>     deployment details
 *   vc:logs:<deploymentId>    runtime/build logs
 *   vc:promote:<deploymentId> promote flow (still confirms)
 *   vc:proj:<projectName>     project details
 *   vc:team:<slug|personal>   set this account's team scope
 */

import { Telegraf, Context, Markup } from "telegraf";
import * as vc from "../providers/vercel.js";
import * as rd from "../providers/render.js";
import { cmdServiceDeploy, resolveService } from "./render.js";
import {
  withProvider,
  escapeHtml,
  fmtAgo,
  comingSoon,
  parseArgs,
  askConfirmAction,
  askTypeConfirm,
  registerConfirmAction,
  formatError,
} from "./shared.js";
import { providerEnabled } from "../config.js";
import { setPending, getPending, clearPending, getConnection, updateConnectionMeta, logActivity } from "../store.js";
import { checkLimit } from "../ratelimit.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

type Acct = NonNullable<Awaited<ReturnType<typeof getConnection>>>;

async function activeAcct(userId: number): Promise<Acct | undefined> {
  return getConnection(userId, "vercel");
}
const acctLine = (a?: Acct): string => (a ? `\n👤 Account: <b>${escapeHtml(a.label)}</b>` : "");
const scopeOfAcct = (a?: Acct): vc.VercelScope => vc.vercelScopeFromAccount(a);

/** Confirm args binding: account + team the prompt was shown for. */
function acctArgs(a?: Acct): Record<string, unknown> {
  return { accountId: a?.accountId ?? "", accountLabel: a?.label ?? "" };
}

/** Persist the resolved scope in confirm args: "" = personal. */
function teamArgs(scope: vc.VercelScope): Record<string, unknown> {
  return { teamId: scope.teamId ?? "" };
}
function scopeFromArgs(args: Record<string, unknown>): vc.VercelScope {
  return { teamId: args.teamId === "" || args.teamId == null ? null : String(args.teamId) };
}

function scopeLabel(a?: Acct): string {
  if (a?.teamId)
    return `team <b>${escapeHtml(a.teamSlug ?? a.teamId)}</b> (this account's /vercel-team choice)`;
  const legacy = vc.parseVercelIdentity(a?.identity);
  if (legacy.teamId)
    return `team <code>${escapeHtml(legacy.teamId)}</code> (legacy choice — /vercel-team to store it on this account)`;
  return "personal account";
}

/** askConfirmAction + account label in prompt + account binding in args. */
async function askBoundConfirm(
  ctx: Context,
  acct: Acct | undefined,
  opts: { kind: string; args: Record<string, unknown>; question: string; yesLabel: string }
) {
  return askConfirmAction(ctx, {
    ...opts,
    args: { ...acctArgs(acct), ...opts.args },
    question: opts.question + acctLine(acct),
  });
}

async function askBoundTypeConfirm(
  ctx: Context,
  acct: Acct | undefined,
  opts: { kind: string; args: Record<string, unknown>; expected: string; prompt: string }
) {
  return askTypeConfirm(ctx, {
    ...opts,
    args: { ...acctArgs(acct), ...opts.args },
    prompt: opts.prompt + acctLine(acct),
  });
}

/**
 * Execute a confirmed action on the account it was confirmed for
 * (args.accountId), not whatever account is active now. Legacy
 * descriptors without an accountId fall back to the active account.
 */
async function runBound(
  ctx: Context,
  action: string,
  args: Record<string, unknown>,
  fn: (acct: Acct) => Promise<string>
): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  const limit = checkLimit(userId, "providerCalls");
  if (!limit.ok) {
    await ctx.reply(`⏳ Provider calls are rate limited — try again in ${limit.retryAfterSec}s.`);
    return;
  }
  const boundId = typeof args.accountId === "string" && args.accountId ? args.accountId : undefined;
  const acct = await getConnection(userId, "vercel", boundId);
  if (!acct) {
    await ctx.reply(
      `❌ That Vercel account${args.accountLabel ? ` (<b>${escapeHtml(String(args.accountLabel))}</b>)` : ""} is no longer connected, so nothing was done.`,
      { parse_mode: "HTML" }
    );
    return;
  }
  try {
    const text = await fn(acct);
    await logActivity(userId, "vercel", action).catch(() => {});
    await ctx.reply(text + acctLine(acct), {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    await ctx.reply(formatError(err), { parse_mode: "HTML" });
  }
}

// ── Pure helpers (tested in tests/providers-flow.test.mjs) ─────────

/**
 * Pick the production alias to promote onto. Custom domains beat
 * *.vercel.app; among customs the shortest is the apex. Deployment-specific
 * hostnames (…-git-<branch>-…, …-<hash>-…) are never chosen.
 */
export function choosePromoteAlias(aliases: string[], projectName?: string): string | undefined {
  const hosts = [
    ...new Set(
      (aliases ?? [])
        .map((a) => String(a).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
        .filter(Boolean)
    ),
  ];
  if (!hosts.length) return undefined;
  const byShortest = (a: string, b: string) => a.length - b.length || a.localeCompare(b);
  const custom = hosts.filter((h) => !h.endsWith(".vercel.app")).sort(byShortest);
  if (custom.length) return custom[0];
  const project = projectName?.toLowerCase();
  if (project && hosts.includes(`${project}.vercel.app`)) return `${project}.vercel.app`;
  const isDeploymentHost = (h: string): boolean => {
    const label = h.replace(/\.vercel\.app$/, "");
    if (label.includes("-git-")) return true; // branch alias
    if (project && label.startsWith(`${project}-`)) {
      // <project>-<team> is a production alias; <project>-<hash>-<team> is not.
      const rest = label.slice(project.length + 1);
      if (/^[a-z0-9]{8,}(-|$)/.test(rest)) return true;
    }
    return false;
  };
  const stable = hosts.filter((h) => !isDeploymentHost(h)).sort(byShortest);
  return stable[0];
}

/**
 * Resolve /env rm: exact env id wins; a key present in several targets is
 * ambiguous unless a target narrows it to one entry. Never first-match.
 */
export function resolveEnvRemoval(
  vars: vc.EnvVarSummary[],
  keyOrId: string,
  target?: string
): { kind: "none" | "one" | "many"; matches: vc.EnvVarSummary[] } {
  const byId = vars.filter((v) => v.id === keyOrId);
  if (byId.length === 1) return { kind: "one", matches: byId };
  let matches = vars.filter((v) => v.key === keyOrId);
  if (target) matches = matches.filter((v) => v.target.includes(target));
  if (matches.length === 0) return { kind: "none", matches: [] };
  if (matches.length === 1) return { kind: "one", matches };
  return { kind: "many", matches };
}

export type DomainsParse =
  | { action: "list"; project: string }
  | { action: "add" | "remove"; project: string; domain: string }
  | { action: "error"; error: string };

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/** Explicit /domains parsing — no fallthrough that lists the wrong project. */
export function parseDomainsArgs(args: string[]): DomainsParse {
  const usage = "Usage:\n/domains <project> — list\n/domains add <project> <domain>\n/domains remove <project> <domain>";
  const [a, b, c, ...extra] = args;
  if (!a) return { action: "error", error: usage };
  if (a === "add" || a === "remove") {
    if (!b || !c || extra.length)
      return { action: "error", error: `Usage: /domains ${a} <project> <domain>` };
    if (!DOMAIN_RE.test(c)) return { action: "error", error: `"${c}" doesn't look like a domain name.` };
    return { action: a, project: b, domain: c.toLowerCase() };
  }
  if (b !== undefined)
    return {
      action: "error",
      error: `I don't know "${a} ${b} …".\n${usage}`,
    };
  return { action: "list", project: a };
}

// ── Projects ───────────────────────────────────────────────────────

export async function cmdProjects(ctx: Context, _args: string[] = []) {
  await withProvider(ctx, "vercel", "projects.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const projects = await vc.listProjects(conn.token, 25, scopeOfAcct(acct));
    if (!projects.length)
      return `🈳 No Vercel projects in this scope (${scopeLabel(acct)}).${acctLine(acct)}`;
    const text =
      `▲ <b>Your projects</b> (${projects.length}${projects.length >= 25 ? ", first 25" : ""}) — scope: ${scopeLabel(acct)}${acctLine(acct)}\n\n` +
      projects
        .map((p) => `• <code>${escapeHtml(p.name)}</code>${p.framework ? ` (${escapeHtml(p.framework)})` : ""} <i>${fmtAgo(p.updatedAt)}</i>`)
        .join("\n") +
      `\n\n/project <name> · /deploy <name> · /deploy <name> preview · /vercel-team`;
    const buttons = projects
      .slice(0, 8)
      .filter((p) => /^[A-Za-z0-9._-]{1,50}$/.test(p.name))
      .map((p) => [Markup.button.callback(`▲ ${p.name}`, `vc:proj:${p.name}`)]);
    return buttons.length
      ? { text, extra: { reply_markup: Markup.inlineKeyboard(buttons).reply_markup } }
      : text;
  });
}

export async function cmdCreateProject(ctx: Context, args: string[]) {
  const [name, repo] = args;
  if (!name) return ctx.reply("Usage: /create-project <name> [github-owner/repo]");
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo))
    return ctx.reply("Repo must look like <code>owner/repo</code>.", { parse_mode: "HTML" });
  await withProvider(
    ctx,
    "vercel",
    "projects.create",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.createProject",
        args: { name, repo: repo ?? "", ...teamArgs(scope) },
        question: `Create Vercel project <b>${escapeHtml(name)}</b>${repo ? ` linked to <code>${escapeHtml(repo)}</code>` : " (no Git repo linked)"} in scope: ${scopeLabel(acct)}?`,
        yesLabel: "✅ Yes, create it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdProject(ctx: Context, args: string[]) {
  const [name] = args;
  if (!name) return ctx.reply("Usage: /project <name>");
  await withProvider(ctx, "vercel", "projects.get", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const p = await vc.getProject(conn.token, name, scopeOfAcct(acct));
    return (
      `▲ <b>Project ${escapeHtml(p.name)}</b> — scope: ${scopeLabel(acct)}${acctLine(acct)}\n\n` +
      `id: <code>${escapeHtml(p.id)}</code>\n` +
      `${p.framework ? `Framework: ${escapeHtml(p.framework)}\n` : ""}` +
      `${p.gitRepo ? `Repo: ${escapeHtml(p.gitRepo)}\n` : "Repo: none linked (deploys need one)\n"}` +
      (p.latestDeployments.length
        ? `\nRecent deployments:\n${p.latestDeployments
            .map(
              (d: { id: string; state: string; url: string; createdAt: string }) =>
                `• ${escapeHtml(d.state ?? "")} <code>${escapeHtml(d.id ?? "")}</code>\n  https://${escapeHtml(d.url)} <i>${fmtAgo(d.createdAt)}</i>`
            )
            .join("\n")}`
        : "") +
      `\n\n/deployments ${escapeHtml(p.name)} · /env ${escapeHtml(p.name)} · /domains ${escapeHtml(p.name)} · /aliases ${escapeHtml(p.name)} · /project-settings ${escapeHtml(p.name)} · /rollback ${escapeHtml(p.name)}`
    );
  });
}

/**
 * /vercel-team [list | personal | <team-id-or-slug>]
 * Lists teams for the ACTIVE account and stores the choice on that
 * account only (updateConnectionMeta). Other accounts keep their own.
 */
export async function cmdVercelTeam(ctx: Context, args: string[]) {
  const [choice] = args;
  await withProvider(ctx, "vercel", "teams.scope", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const teams = await vc.listTeams(conn.token).catch(() => [] as vc.TeamSummary[]);
    const teamList = teams.length
      ? teams.map((t) => `• <code>${escapeHtml(t.slug)}</code>${t.name ? ` (${escapeHtml(t.name)})` : ""} — <code>${escapeHtml(t.id)}</code>`).join("\n")
      : "No teams visible to this account's token.";
    if (!choice || choice === "list") {
      const text =
        `▲ <b>Vercel scope</b>: ${scopeLabel(acct)}${acctLine(acct)}\n\n` +
        `Teams for this account:\n${teamList}\n\n` +
        `/vercel-team <slug-or-id> — use that team for this account\n/vercel-team personal — use this account's personal scope\n\n` +
        `The choice is stored on this account only; your other Vercel accounts keep their own team.`;
      const buttons = [
        ...teams
          .filter((t) => /^[A-Za-z0-9._-]{1,50}$/.test(t.slug))
          .slice(0, 8)
          .map((t) => [Markup.button.callback(`👥 ${t.slug}`, `vc:team:${t.slug}`)]),
        [Markup.button.callback("👤 Personal account", "vc:team:personal")],
      ];
      return { text, extra: { reply_markup: Markup.inlineKeyboard(buttons).reply_markup } };
    }
    if (!acct) return "No active Vercel account found — reconnect with /connect vercel.";
    if (choice === "personal") {
      await updateConnectionMeta(user.telegramUserId, "vercel", acct.accountId, {
        teamId: "",
        teamSlug: "",
      });
      return `✅ Scope for <b>${escapeHtml(acct.label)}</b> set to its <b>personal account</b>. /projects to check.`;
    }
    const team = teams.find(
      (t) => t.id === choice || t.slug.toLowerCase() === choice.toLowerCase() || t.name?.toLowerCase() === choice.toLowerCase()
    );
    if (!team)
      return `No team matching <code>${escapeHtml(choice)}</code> is visible to this account, so I didn't change anything.${acctLine(acct)}\n\nTeams for this account:\n${teamList}`;
    await updateConnectionMeta(user.telegramUserId, "vercel", acct.accountId, {
      teamId: team.id,
      teamSlug: team.slug,
    });
    return `✅ Scope for <b>${escapeHtml(acct.label)}</b> set to team <b>${escapeHtml(team.slug)}</b> (<code>${escapeHtml(team.id)}</code>). /projects to check.`;
  });
}

// ── Deployments ────────────────────────────────────────────────────

export async function cmdDeploy(ctx: Context, args: string[]) {
  // NL passes [provider, project, ref]; command forms:
  //   /deploy <project> [ref]            production
  //   /deploy <project> preview [ref]    preview (never touches production)
  //   /deploy render <service>           Render deploy trigger
  let [a, b, c] = args;
  let provider = "vercel";
  if (a === "vercel" || a === "render") {
    provider = a;
    [a, b, c] = [b, c, args[3]];
  }
  if (!a)
    return ctx.reply(
      "Usage:\n/deploy <project> [ref=main] — production\n/deploy <project> preview [ref] — preview deployment\n/deploy render <service> — trigger a Render deploy"
    );
  if (provider === "render") {
    if (!providerEnabled("render")) return comingSoon(ctx, "Render");
    return cmdServiceDeploy(ctx, [a, ...(b ? [b] : [])]);
  }
  let target: vc.DeployTarget = "production";
  let ref = "main";
  if (b === "preview" || b === "production") {
    target = b;
    ref = c ?? "main";
  } else if (b) {
    ref = b;
  }
  await withProvider(
    ctx,
    "vercel",
    "deployments.create",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const p = await vc.getProject(conn.token, a, scope); // resolve before confirming
      if (!p.gitRepo)
        return `Project <b>${escapeHtml(p.name)}</b> has no Git repository connected, so Tandem can't deploy it. Link a repo in the Vercel dashboard first.`;
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.deploy",
        args: { project: p.name, ref, target, ...teamArgs(scope) },
        question:
          `Deploy <b>${escapeHtml(p.name)}</b> to <b>${target}</b>?\n\n` +
          `repo: <code>${escapeHtml(p.gitRepo)}</code>\nref: <code>${escapeHtml(ref)}</code>\ntarget: <b>${target}</b>` +
          (target === "preview" ? `\nPreview only — the production alias is not touched.` : "") +
          `\nscope: ${scopeLabel(acct)}`,
        yesLabel: target === "preview" ? "🧪 Yes, deploy preview" : "🚀 Yes, deploy to production",
      });
    },
    { logActivity: false }
  );
}

export async function cmdRedeploy(ctx: Context, args: string[]) {
  const [deploymentId] = args;
  if (!deploymentId) return ctx.reply("Usage: /redeploy <deployment-id>\nIds are shown in full by /deployments.");
  await withProvider(
    ctx,
    "vercel",
    "deployments.restore",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const d = await vc.getDeployment(conn.token, deploymentId, scope);
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.redeploy",
        args: { deploymentId: String(d.id), ...teamArgs(scope) },
        question:
          `Restore deployment <code>${escapeHtml(String(d.id))}</code> as <b>production</b>? (rollback semantics — production points back at this build)\n\n` +
          `url: https://${escapeHtml(d.url)}\nstate: ${escapeHtml(d.state ?? "unknown")}${d.target ? `\ntarget: ${escapeHtml(d.target)}` : ""}`,
        yesLabel: "♻️ Yes, restore it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdDeployments(ctx: Context, args: string[]) {
  // NL passes [provider, project]
  let [a, b] = args;
  if (a === "vercel" || a === "render") {
    if (a === "render") {
      if (!providerEnabled("render")) return comingSoon(ctx, "Render");
      return withProvider(ctx, "render", "deploys.list", async (conn, user) => {
        const renderAcct = await getConnection(user.telegramUserId, "render");
        const renderLine = renderAcct ? `\n👤 Account: <b>${escapeHtml(renderAcct.label)}</b>` : "";
        const services = await rd.listServices(conn.token);
        if (!services.length) return `🈳 No Render services.${renderLine}`;
        const resolved = b ? resolveService(services, b) : { kind: "one" as const, matches: [services[0]] };
        if (resolved.kind === "many")
          return (
            `Several Render services are named <b>${escapeHtml(b)}</b> — use the id:\n\n` +
            resolved.matches.map((s) => `• <code>${escapeHtml(s.id)}</code>`).join("\n")
          );
        if (resolved.kind === "none") return `No Render service matching <code>${escapeHtml(b)}</code>. See /services.`;
        const target = resolved.matches[0];
        const deploys = await rd.listDeploys(conn.token, target.id);
        return (
          `🟣 <b>Deploys</b> — ${escapeHtml(target.name)} (<code>${escapeHtml(target.id)}</code>)${renderLine}\n\n` +
          (deploys
            .map(
              (d) =>
                `• ${escapeHtml(d.status)} ${d.commit ? `<code>${escapeHtml(d.commit)}</code>` : ""} <i>${fmtAgo(d.finishedAt)}</i>\n  <code>${escapeHtml(d.id)}</code>`
            )
            .join("\n") || "🈳 No deploys.") +
          `\n\n/service-deploy ${escapeHtml(target.id)} · /restart ${escapeHtml(target.id)} · /service ${escapeHtml(target.id)}`
        );
      });
    }
    a = b;
    b = "";
  }
  await withProvider(ctx, "vercel", "deployments.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const list = await vc.listDeployments(conn.token, a || undefined, 15, scopeOfAcct(acct));
    if (!list.length) return `🈳 No deployments.${acctLine(acct)}`;
    const icon = (s?: string) => (s === "READY" ? "✅" : s === "ERROR" ? "❌" : "🔄");
    const text =
      `☁️ <b>Deployments</b>${a ? ` — ${escapeHtml(a)}` : ""} (${list.length})${acctLine(acct)}\n\n` +
      list
        .map(
          (d) =>
            `${icon(d.state)} [${escapeHtml(d.state ?? "")}${d.target ? ` · ${escapeHtml(d.target)}` : ""}] <i>${fmtAgo(d.createdAt)}</i>\n` +
            `  <code>${escapeHtml(d.id ?? "")}</code>\n  https://${escapeHtml(d.url)}`
        )
        .join("\n") +
      `\n\n/deployment <id> · /logs <id> · /promote <id> · /redeploy <id>`;
    // Tap-to-act for the newest few; full ids above stay copyable regardless.
    const buttons = list
      .slice(0, 8)
      .filter((d) => d.id && /^[A-Za-z0-9_-]+$/.test(d.id))
      .map((d) => [
        Markup.button.callback(`ℹ️ ${String(d.id).slice(0, 14)}`, `vc:dep:${d.id}`),
        Markup.button.callback("🚀 Promote", `vc:promote:${d.id}`),
      ]);
    return buttons.length
      ? { text, extra: { reply_markup: Markup.inlineKeyboard(buttons).reply_markup } }
      : text;
  });
}

export async function cmdDeployment(ctx: Context, args: string[]) {
  const [id] = args;
  if (!id) return ctx.reply("Usage: /deployment <deployment-id>");
  await withProvider(ctx, "vercel", "deployments.get", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const d = await vc.getDeployment(conn.token, id, scopeOfAcct(acct));
    return (
      `☁️ <b>Deployment</b>${acctLine(acct)}\n\n` +
      `id: <code>${escapeHtml(String(d.id))}</code>\n` +
      `url: https://${escapeHtml(d.url)}\n` +
      `state: ${escapeHtml(d.state ?? "")}${d.target ? `\ntarget: ${escapeHtml(d.target)}` : ""}\n` +
      `${d.errorMessage ? `error: ${escapeHtml(d.errorMessage)}\n` : ""}` +
      `\n/logs ${escapeHtml(String(d.id))} · /promote ${escapeHtml(String(d.id))} · /redeploy ${escapeHtml(String(d.id))}`
    );
  });
}

/**
 * /logs <deployment-id> [runtime|build]
 * Default tries real runtime logs; when the API/plan refuses (or none
 * exist yet) it falls back to build events and labels them as such —
 * build events are never passed off as runtime logs.
 */
export async function cmdLogs(ctx: Context, args: string[]) {
  const [id, mode] = args;
  if (!id) return ctx.reply("Usage: /logs <deployment-id> [runtime|build]");
  if (mode && mode !== "runtime" && mode !== "build")
    return ctx.reply("Usage: /logs <deployment-id> [runtime|build]");
  await withProvider(ctx, "vercel", "deployments.logs", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const scope = scopeOfAcct(acct);
    if (mode !== "build") {
      try {
        const lines = await vc.deploymentRuntimeLogs(conn.token, id, scope, 40);
        if (lines.length)
          return (
            `📜 <b>Runtime logs</b> — <code>${escapeHtml(id)}</code>${acctLine(acct)}\n\n` +
            lines
              .slice(-30)
              .map(
                (l) =>
                  `${l.level === "error" ? "❌" : l.level === "warning" ? "⚠️" : "•"} ${l.source ? `<code>${escapeHtml(l.source)}</code> ` : ""}${escapeHtml(l.message.slice(0, 180))}`
              )
              .join("\n") +
            (lines.length > 30 ? `\n\n<i>Showing the last 30 of ${lines.length} lines fetched.</i>` : "")
          );
        if (mode === "runtime")
          return `📜 <b>Runtime logs</b> — <code>${escapeHtml(id)}</code>${acctLine(acct)}\n\n🈳 No runtime log lines yet (the deployment may not have served traffic). /logs ${escapeHtml(id)} build for build events.`;
      } catch (err) {
        if (mode === "runtime") throw err;
        // fall through to build events, labelled honestly below
      }
    }
    const events = await vc.deploymentEvents(conn.token, id, scope);
    return (
      `📜 <b>Build events</b> (not runtime logs) — <code>${escapeHtml(id)}</code>${acctLine(acct)}\n\n` +
      (events
        .map((e: { type?: unknown; text?: unknown }) => `• <code>${escapeHtml(String(e.type ?? ""))}</code> ${escapeHtml(String(e.text ?? "").slice(0, 120))}`)
        .join("\n") || "🈳 No events.") +
      `\n\n/logs ${escapeHtml(id)} runtime for runtime logs.`
    );
  });
}

export async function cmdPromote(ctx: Context, args: string[]) {
  const [deploymentId] = args;
  if (!deploymentId) return ctx.reply("Usage: /promote <deployment-id>\nMakes that deployment the live production one.");
  await withProvider(
    ctx,
    "vercel",
    "deployments.promote",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const d = await vc.getDeployment(conn.token, deploymentId, scope);
      let projectName: string | undefined;
      if (d.projectId) {
        const proj = await vc.getProject(conn.token, d.projectId, scope).catch(() => null);
        projectName = proj?.name;
      }
      const alias = choosePromoteAlias(d.aliases ?? [], projectName) ?? (projectName ? `${projectName}.vercel.app` : undefined);
      if (!alias)
        return "Couldn't determine the production alias for that deployment, so I won't promote it blind. Check the project in Vercel and try /promote again.";
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.promote",
        args: { deploymentId: String(d.id), alias, ...teamArgs(scope) },
        question:
          `Promote deployment <code>${escapeHtml(String(d.id))}</code> to <b>production</b>?\n\n` +
          `It becomes the live <b>${escapeHtml(alias)}</b>.\n` +
          `deployment url: https://${escapeHtml(d.url)}\nstate: ${escapeHtml(d.state ?? "unknown")}`,
        yesLabel: "🚀 Yes, promote it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdDeploymentCancel(ctx: Context, args: string[]) {
  const [deploymentId] = args;
  if (!deploymentId) return ctx.reply("Usage: /deployment-cancel <deployment-id>");
  await withProvider(
    ctx,
    "vercel",
    "deployments.cancel",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const d = await vc.getDeployment(conn.token, deploymentId, scope);
      if (["READY", "ERROR", "CANCELED"].includes(String(d.state ?? "").toUpperCase()))
        return `Deployment <code>${escapeHtml(String(d.id))}</code> is already ${escapeHtml(d.state ?? "")} — nothing to cancel.`;
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.deploymentCancel",
        args: { deploymentId: String(d.id), ...teamArgs(scope) },
        question: `Cancel deployment <code>${escapeHtml(String(d.id))}</code> (https://${escapeHtml(d.url)}, state ${escapeHtml(d.state ?? "unknown")})?`,
        yesLabel: "🚫 Yes, cancel it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdProjectDelete(ctx: Context, args: string[]) {
  const [name] = args;
  if (!name) return ctx.reply("Usage: /project-delete <name>");
  await withProvider(
    ctx,
    "vercel",
    "projects.delete",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const p = await vc.getProject(conn.token, name, scope); // resolve before asking
      await askBoundTypeConfirm(ctx, acct, {
        kind: "vercel.projectDelete",
        args: { projectId: p.id, name: p.name, ...teamArgs(scope) },
        expected: p.name,
        prompt:
          `🚨 Permanently delete Vercel project <b>${escapeHtml(p.name)}</b> (<code>${escapeHtml(p.id)}</code>)` +
          `${p.gitRepo ? ` linked to <code>${escapeHtml(p.gitRepo)}</code>` : ""}, including its deployments, env vars and domains? This cannot be undone.`,
      });
    },
    { logActivity: false }
  );
}

// ── Env vars ───────────────────────────────────────────────────────

const ENV_TARGETS = ["production", "preview", "development"];

export async function cmdEnv(ctx: Context, args: string[]) {
  const [sub, project, key, ...rest] = args;
  if (sub === "set") {
    if (!project || !key)
      return ctx.reply(
        "Usage: /env set <project> <key> [production|preview|development]\nI'll ask for the value privately — never put it in the command."
      );
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      return ctx.reply(`<code>${escapeHtml(key)}</code> isn't a valid env var name (letters, digits, underscore; no leading digit).`, {
        parse_mode: "HTML",
      });
    const target = (rest[0] ?? "production").toLowerCase();
    if (rest.length > 1 || !ENV_TARGETS.includes(target)) {
      // Anything beyond an optional target word may be a leaked value:
      // delete the message first, then explain. Never echo it back.
      try { await ctx.deleteMessage(); } catch { /* warned below */ }
      return ctx.reply(
        "⚠️ Don't put secret values in a command — they stay in chat history. I tried to delete that message; delete it yourself and rotate the secret if anyone saw it.\n\n" +
          `Run /env set <project> <key> [${ENV_TARGETS.join("|")}] with no value and I'll ask for it privately.`
      );
    }
    if (!ctx.from) return;
    // Connection (and project) checked BEFORE soliciting the secret.
    await withProvider(
      ctx,
      "vercel",
      "env.set",
      async (conn, user) => {
        const acct = await activeAcct(user.telegramUserId);
        const scope = scopeOfAcct(acct);
        const vars = await vc.listEnv(conn.token, project, scope);
        const existing = vars.filter((v) => v.key === key);
        const sameTarget = existing.filter((v) => v.target.includes(target));
        // Pending kind handled by the intake handler in register() below:
        // it carries target + account binding bot.ts's envset flow lacks.
        await setPending(ctx.from!.id, {
          kind: "vcenvset",
          startedAt: new Date().toISOString(),
          data: {
            project,
            key,
            target,
            accountId: acct?.accountId ?? "",
            accountLabel: acct?.label ?? "",
            teamId: scope.teamId ?? "",
          },
        });
        await ctx.reply(
          `🔐 Send the value for <code>${escapeHtml(key)}</code> on <b>${escapeHtml(project)}</b> (${escapeHtml(target)}) as your next message. ` +
            `I'll delete it immediately and ask you to confirm. /cancel to abort.${acctLine(acct)}` +
            (sameTarget.length
              ? `\n\nThis replaces the existing ${escapeHtml(target)} value.`
              : existing.length
                ? `\n\n<code>${escapeHtml(key)}</code> exists for ${existing.map((v) => escapeHtml(v.target.join("+"))).join(", ")}; this adds a separate ${escapeHtml(target)} entry.`
                : ""),
          { parse_mode: "HTML" }
        );
      },
      { logActivity: false }
    );
    return;
  }
  if (sub === "rm") {
    if (!project || !key) return ctx.reply("Usage: /env rm <project> <key> [production|preview|development]");
    const target = rest[0]?.toLowerCase();
    if (target && !ENV_TARGETS.includes(target))
      return ctx.reply(`Target must be one of: ${ENV_TARGETS.join(", ")}.`);
    await withProvider(
      ctx,
      "vercel",
      "env.remove",
      async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
        const scope = scopeOfAcct(acct);
        const vars = await vc.listEnv(conn.token, project, scope);
        const resolved = resolveEnvRemoval(vars, key, target);
        if (resolved.kind === "none")
          return `No env var <code>${escapeHtml(key)}</code>${target ? ` in ${escapeHtml(target)}` : ""} on ${escapeHtml(project)}. See /env ${escapeHtml(project)}.`;
        if (resolved.kind === "many")
          return (
            `⚠️ <code>${escapeHtml(key)}</code> exists in several targets on <b>${escapeHtml(project)}</b> — I won't delete the first match. ` +
            `Say which one:\n\n` +
            resolved.matches
              .map((v) => `• [${escapeHtml(v.target.join(", "))}] <code>${escapeHtml(v.id)}</code>\n  /env rm ${escapeHtml(project)} ${escapeHtml(key)} ${escapeHtml(v.target[0] ?? "")}`)
              .join("\n")
          );
        const entry = resolved.matches[0];
        await askBoundConfirm(ctx, acct, {
          kind: "vercel.envRemove",
          args: { project, envId: entry.id, key: entry.key, targets: entry.target, ...teamArgs(scope) },
          question: `Delete env var <code>${escapeHtml(entry.key)}</code> [${escapeHtml(entry.target.join(", "))}] from <b>${escapeHtml(project)}</b>?`,
          yesLabel: `🗑 Yes, delete ${entry.key}`,
        });
      },
      { logActivity: false }
    );
    return;
  }
  if (sub && sub !== "set" && sub !== "rm") {
    // /env <project> [production|preview|development]
    const filter = project?.toLowerCase();
    if (filter && !ENV_TARGETS.includes(filter))
      return ctx.reply(`Target must be one of: ${ENV_TARGETS.join(", ")}.`);
    if (key) return ctx.reply("Usage: /env <project> [production|preview|development]");
    return withProvider(ctx, "vercel", "env.list", async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const all = await vc.listEnv(conn.token, sub, scopeOfAcct(acct));
      const vars = filter ? all.filter((v) => v.target.includes(filter)) : all;
      return (
        `🔐 <b>Env vars</b> — ${escapeHtml(sub)}${filter ? ` [${escapeHtml(filter)}]` : ""} (keys only, values never shown)${acctLine(acct)}\n\n` +
        (vars.map((v) => `• <code>${escapeHtml(v.key)}</code> [${escapeHtml(v.target.join(","))}]`).join("\n") ||
          (filter ? `🈳 No env vars in ${escapeHtml(filter)}.` : "🈳 No env vars.")) +
        `\n\n/env ${escapeHtml(sub)} production|preview|development — filter by target\n/env set ${escapeHtml(sub)} <key> [target] — value asked privately\n/env rm ${escapeHtml(sub)} <key> [target]`
      );
    });
  }
  return ctx.reply(
    "Usage:\n/env <project> [target] — list\n/env set <project> <key> [target] (value asked privately)\n/env rm <project> <key> [target]\nTargets: production, preview, development."
  );
}

// ── Domains ────────────────────────────────────────────────────────

function dnsGuidance(domain: string): string {
  const labels = domain.split(".").length;
  return labels <= 2
    ? `Point the apex at Vercel with an A record to 76.76.21.21 (or the exact value Vercel shows in the dashboard) to verify.`
    : `Point it at Vercel with a CNAME to cname.vercel-dns.com (or the exact value Vercel shows in the dashboard) to verify.`;
}

async function askDomainRemove(ctx: Context, project: string, domain: string) {
  await withProvider(
    ctx,
    "vercel",
    "domains.remove",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const domains = await vc.listDomains(conn.token, project, scope);
      const found = domains.find((d: { name: string; verified: boolean }) => d.name.toLowerCase() === domain.toLowerCase());
      if (!found)
        return `Domain <b>${escapeHtml(domain)}</b> isn't attached to <b>${escapeHtml(project)}</b>. See /domains ${escapeHtml(project)}.`;
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.domainRemove",
        args: { project, domain: found.name, ...teamArgs(scope) },
        question: `Remove domain <b>${escapeHtml(found.name)}</b> (${found.verified ? "verified" : "unverified"}) from project <b>${escapeHtml(project)}</b>? It will stop serving this project.`,
        yesLabel: "🗑 Yes, remove it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdDomains(ctx: Context, args: string[]) {
  const parsed = parseDomainsArgs(args);
  if (parsed.action === "error") return ctx.reply(parsed.error);
  if (parsed.action === "remove") return askDomainRemove(ctx, parsed.project, parsed.domain);
  if (parsed.action === "add") {
    const { project, domain } = parsed;
    await withProvider(
      ctx,
      "vercel",
      "domains.add",
      async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
        const scope = scopeOfAcct(acct);
        const p = await vc.getProject(conn.token, project, scope); // resolve first
        await askBoundConfirm(ctx, acct, {
          kind: "vercel.domainAdd",
          args: { project: p.name, domain, ...teamArgs(scope) },
          question: `Add domain <b>${escapeHtml(domain)}</b> to project <b>${escapeHtml(p.name)}</b>?`,
          yesLabel: "✅ Yes, add it",
        });
      },
      { logActivity: false }
    );
    return;
  }
  await withProvider(ctx, "vercel", "domains.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const domains = await vc.listDomains(conn.token, parsed.project, scopeOfAcct(acct));
    return (
      `🌐 <b>Domains</b> — ${escapeHtml(parsed.project)}${acctLine(acct)}\n\n` +
      (domains
        .map(
          (d) =>
            `${d.verified ? "✅ verified" : "⏳ unverified"} ${escapeHtml(d.name)}${d.primary ? " ⭐" : ""}${d.redirect ? ` → ${escapeHtml(d.redirect)}` : ""}${d.gitBranch ? ` [branch ${escapeHtml(d.gitBranch)}]` : ""}`
        )
        .join("\n") || "🈳 No custom domains.") +
      `\n\n/domain-status ${escapeHtml(parsed.project)} <domain> — verification detail\n/domains add ${escapeHtml(parsed.project)} example.com\n/domains remove ${escapeHtml(parsed.project)} example.com`
    );
  });
}

export async function cmdDomainRemove(ctx: Context, args: string[]) {
  const [project, domain] = args;
  if (!project || !domain) return ctx.reply("Usage: /domain-remove <project> <domain>");
  if (!DOMAIN_RE.test(domain)) return ctx.reply(`"${escapeHtml(domain)}" doesn't look like a domain name.`, { parse_mode: "HTML" });
  return askDomainRemove(ctx, project, domain.toLowerCase());
}


// ── Rollback, aliases, settings/protection, domain status ──────────

/** /rollback <project> — restore the previous READY production deployment. */
export async function cmdRollback(ctx: Context, args: string[]) {
  const [project] = args;
  if (!project) return ctx.reply("Usage: /rollback <project>\nRestores the previous production deployment.");
  await withProvider(
    ctx,
    "vercel",
    "deployments.rollback",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const scope = scopeOfAcct(acct);
      const prod = await vc.listProductionDeployments(conn.token, project, scope);
      if (prod.length < 2)
        return (
          `No previous READY production deployment to roll back to for <b>${escapeHtml(project)}</b> ` +
          `(found ${prod.length}).${acctLine(acct)}\n\n/deployments ${escapeHtml(project)} to see what's there.`
        );
      const [current, previous] = prod;
      await askBoundConfirm(ctx, acct, {
        kind: "vercel.rollback",
        args: { project, deploymentId: String(previous.id), ...teamArgs(scope) },
        question:
          `Roll back <b>${escapeHtml(project)}</b> production to the previous deployment?\n\n` +
          `Current: <code>${escapeHtml(String(current.id))}</code> https://${escapeHtml(current.url)} <i>${fmtAgo(current.createdAt)}</i>\n` +
          `Rollback to: <code>${escapeHtml(String(previous.id))}</code> https://${escapeHtml(previous.url)} <i>${fmtAgo(previous.createdAt)}</i>\n` +
          `scope: ${scopeLabel(acct)}`,
        yesLabel: "⏪ Yes, roll back",
      });
    },
    { logActivity: false }
  );
}

export async function cmdAliases(ctx: Context, args: string[]) {
  const [project] = args;
  await withProvider(ctx, "vercel", "aliases.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const aliases = await vc.listAliases(conn.token, project || undefined, scopeOfAcct(acct));
    if (!aliases.length)
      return `🈳 No aliases${project ? ` for <b>${escapeHtml(project)}</b>` : ""} in this scope (${scopeLabel(acct)}).${acctLine(acct)}`;
    return (
      `🔗 <b>Aliases</b>${project ? ` — ${escapeHtml(project)}` : ""} (${aliases.length}${aliases.length >= 50 ? ", first 50" : ""})${acctLine(acct)}\n\n` +
      aliases
        .map(
          (a) =>
            `• https://${escapeHtml(a.alias)}${a.deploymentId ? `\n  → <code>${escapeHtml(a.deploymentId)}</code>` : ""}`
        )
        .join("\n") +
      (project ? "" : `\n\n/aliases <project> to filter.`)
    );
  });
}

function protectionLines(p: vc.ProjectSettings["protection"]): string {
  const yn = (v: boolean | "unknown") => (v === "unknown" ? "unknown (not reported)" : v ? "on" : "off");
  return (
    `SSO / Vercel Authentication: ${escapeHtml(p.sso === "off" ? "off" : p.sso === "unknown" ? "unknown (not reported)" : `on (${p.sso})`)}\n` +
    `Password protection: ${yn(p.password)}\n` +
    `Trusted IPs: ${yn(p.trustedIps)}`
  );
}

export async function cmdProjectSettings(ctx: Context, args: string[]) {
  const [name] = args;
  if (!name) return ctx.reply("Usage: /project-settings <project>");
  await withProvider(ctx, "vercel", "projects.settings", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const s = await vc.getProjectSettings(conn.token, name, scopeOfAcct(acct));
    const row = (label: string, value?: string) => `${label}: ${value ? `<code>${escapeHtml(value)}</code>` : "<i>default / not set</i>"}\n`;
    return (
      `⚙️ <b>Project settings</b> — ${escapeHtml(s.name)} (read-only)${acctLine(acct)}\n\n` +
      row("Framework", s.framework) +
      row("Root directory", s.rootDirectory) +
      row("Build command", s.buildCommand) +
      row("Dev command", s.devCommand) +
      row("Install command", s.installCommand) +
      row("Output directory", s.outputDirectory) +
      row("Node version", s.nodeVersion) +
      row("Function region", s.serverlessFunctionRegion) +
      (s.gitRepo ? `Repo: ${escapeHtml(s.gitRepo)}${s.gitBranch ? ` (production branch <code>${escapeHtml(s.gitBranch)}</code>)` : ""}\n` : "Repo: none linked\n") +
      `\n<b>Deployment protection</b>\n${protectionLines(s.protection)}\n\n` +
      `<i>Change settings in the Vercel dashboard; Tandem reads them so you can check before deploying.</i>`
    );
  });
}

export async function cmdProtection(ctx: Context, args: string[]) {
  const [name] = args;
  if (!name) return ctx.reply("Usage: /protection <project>\nShows deployment-protection status.");
  await withProvider(ctx, "vercel", "projects.protection", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const s = await vc.getProjectSettings(conn.token, name, scopeOfAcct(acct));
    return (
      `🛡 <b>Deployment protection</b> — ${escapeHtml(s.name)}${acctLine(acct)}\n\n` +
      protectionLines(s.protection) +
      `\n\n<i>Read from the project record. Toggle protection in the Vercel dashboard (Project → Settings → Deployment Protection).</i>`
    );
  });
}

/** /domain-status <project> <domain> [verify] */
export async function cmdDomainStatus(ctx: Context, args: string[]) {
  const [project, domain, sub] = args;
  if (!project || !domain) return ctx.reply("Usage: /domain-status <project> <domain> [verify]");
  if (!DOMAIN_RE.test(domain)) return ctx.reply(`"${escapeHtml(domain)}" doesn't look like a domain name.`, { parse_mode: "HTML" });
  if (sub === "verify") {
    await withProvider(
      ctx,
      "vercel",
      "domains.verify",
      async (conn, user) => {
        const acct = await activeAcct(user.telegramUserId);
        const scope = scopeOfAcct(acct);
        const status = await vc.getDomainStatus(conn.token, project, domain.toLowerCase(), scope);
        if (status.verified)
          return `✅ <b>${escapeHtml(status.name)}</b> is already verified on <b>${escapeHtml(project)}</b>.${acctLine(acct)}`;
        await askBoundConfirm(ctx, acct, {
          kind: "vercel.domainVerify",
          args: { project, domain: status.name, ...teamArgs(scope) },
          question: `Ask Vercel to re-check verification for <b>${escapeHtml(status.name)}</b> on <b>${escapeHtml(project)}</b> now?`,
          yesLabel: "🔍 Yes, verify now",
        });
      },
      { logActivity: false }
    );
    return;
  }
  if (sub) return ctx.reply("Usage: /domain-status <project> <domain> [verify]");
  await withProvider(ctx, "vercel", "domains.status", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const status = await vc.getDomainStatus(conn.token, project, domain.toLowerCase(), scopeOfAcct(acct));
    return (
      `🌐 <b>${escapeHtml(status.name)}</b> on ${escapeHtml(project)}${acctLine(acct)}\n\n` +
      `Verification: ${status.verified ? "✅ verified" : "⏳ not verified yet"}\n` +
      (status.primary ? "Primary domain ⭐\n" : "") +
      (status.redirect ? `Redirects to: ${escapeHtml(status.redirect)}\n` : "") +
      (status.gitBranch ? `Git branch: <code>${escapeHtml(status.gitBranch)}</code>\n` : "") +
      (!status.verified && status.verification.length
        ? `\nAdd this DNS record to prove ownership:\n` +
          status.verification
            .map((v) => `• <code>${escapeHtml(v.type)}</code> ${escapeHtml(v.domain)} → <code>${escapeHtml(v.value)}</code>${v.reason ? ` (${escapeHtml(v.reason)})` : ""}`)
            .join("\n") +
          `\n\nThen /domain-status ${escapeHtml(project)} ${escapeHtml(status.name)} verify`
        : !status.verified
          ? `\n${dnsGuidance(status.name)}\nThen /domain-status ${escapeHtml(project)} ${escapeHtml(status.name)} verify`
          : "")
    );
  });
}

// ── Registration: persisted confirm handlers + commands + callbacks ─

export function register(bot: Telegraf) {
  registerConfirmAction("vercel.createProject", async (ctx, args) => {
    await runBound(ctx, "projects.create", args, async (acct) => {
      const repo = String(args.repo ?? "") || undefined;
      const p = await vc.createProject(acct.token, String(args.name), repo, scopeFromArgs(args));
      return `✅ Project <code>${escapeHtml(p.name)}</code> created${repo ? ` and linked to ${escapeHtml(repo)}` : ""}.\n/deploy ${escapeHtml(p.name)} when ready.`;
    });
  });
  registerConfirmAction("vercel.deploy", async (ctx, args) => {
    await runBound(ctx, "deployments.create", args, async (acct) => {
      const target: vc.DeployTarget = args.target === "preview" ? "preview" : "production";
      const d = await vc.deploy(acct.token, String(args.project), String(args.ref ?? "main"), scopeFromArgs(args), target);
      return `${target === "preview" ? "🧪 <b>Preview deployment started</b>" : "🚀 <b>Production deployment started</b>"} — ${escapeHtml(String(args.project))} from <code>${escapeHtml(String(args.ref ?? "main"))}</code>\n\nhttps://${escapeHtml(d.url)}\nstate: ${escapeHtml(d.state)}\nid: <code>${escapeHtml(d.id)}</code>\n\n/deployment ${escapeHtml(d.id)} for details.`;
    });
  });
  registerConfirmAction("vercel.redeploy", async (ctx, args) => {
    await runBound(ctx, "deployments.restore", args, async (acct) => {
      const d = await vc.restoreDeployment(acct.token, String(args.deploymentId), scopeFromArgs(args));
      return `♻️ Restored to production: https://${escapeHtml(d.url)} (${escapeHtml(d.state)})\nid: <code>${escapeHtml(d.id)}</code>`;
    });
  });
  registerConfirmAction("vercel.rollback", async (ctx, args) => {
    await runBound(ctx, "deployments.rollback", args, async (acct) => {
      const d = await vc.restoreDeployment(acct.token, String(args.deploymentId), scopeFromArgs(args));
      return `⏪ <b>${escapeHtml(String(args.project))}</b> rolled back to deployment <code>${escapeHtml(String(args.deploymentId))}</code>.\nhttps://${escapeHtml(d.url)} (${escapeHtml(d.state)})`;
    });
  });
  registerConfirmAction("vercel.envRemove", async (ctx, args) => {
    await runBound(ctx, "env.remove", args, async (acct) => {
      await vc.removeEnv(acct.token, String(args.project), String(args.envId), scopeFromArgs(args));
      const targets = Array.isArray(args.targets) ? (args.targets as string[]).join(", ") : "";
      return `🗑 Removed <code>${escapeHtml(String(args.key))}</code>${targets ? ` [${escapeHtml(targets)}]` : ""} from ${escapeHtml(String(args.project))}.`;
    });
  });
  // Env set: value arrives via the vcenvset intake below (encrypted in
  // the confirmation descriptor). Target-aware and account-bound; this
  // also overrides bot.ts's legacy "env.set" handler, whose descriptors
  // (project/key/value, production) still work through the same code.
  const envSetHandler = async (ctx: Context, args: Record<string, unknown>) => {
    const project = String(args.project ?? "");
    const key = String(args.key ?? "");
    const value = String(args.value ?? "");
    const target = ENV_TARGETS.includes(String(args.target)) ? String(args.target) : "production";
    await runBound(ctx, "env.set", args, async (acct) => {
      const scope = "teamId" in args ? scopeFromArgs(args) : scopeOfAcct(acct);
      const vars = await vc.listEnv(acct.token, project, scope);
      const sameTarget = vars.filter((v) => v.key === key && v.target.includes(target));
      if (sameTarget.length > 1)
        return `⚠️ <code>${escapeHtml(key)}</code> has ${sameTarget.length} entries covering ${escapeHtml(target)} on ${escapeHtml(project)}. Remove the duplicates first so I don't update the wrong one. Nothing was changed.`;
      if (sameTarget.length === 1) {
        await vc.updateEnv(acct.token, project, sameTarget[0].id, value, scope);
        return `✅ Env <code>${escapeHtml(key)}</code> updated on ${escapeHtml(project)} (${escapeHtml(target)}).`;
      }
      await vc.setEnv(acct.token, project, key, value, [target], scope);
      return `✅ Env <code>${escapeHtml(key)}</code> set on ${escapeHtml(project)} (${escapeHtml(target)}).`;
    });
  };
  registerConfirmAction("vercel.envSet", envSetHandler);
  registerConfirmAction("env.set", envSetHandler);
  registerConfirmAction("vercel.domainAdd", async (ctx, args) => {
    await runBound(ctx, "domains.add", args, async (acct) => {
      const d = await vc.addDomain(acct.token, String(args.project), String(args.domain), scopeFromArgs(args));
      return `✅ Domain ${escapeHtml(d.name)} added to ${escapeHtml(String(args.project))}${d.verified ? " (verified)" : ` — not verified yet. ${dnsGuidance(d.name)}`}`;
    });
  });
  registerConfirmAction("vercel.domainVerify", async (ctx, args) => {
    await runBound(ctx, "domains.verify", args, async (acct) => {
      const status = await vc.verifyDomain(acct.token, String(args.project), String(args.domain), scopeFromArgs(args));
      return status.verified
        ? `✅ <b>${escapeHtml(status.name)}</b> is now verified on <b>${escapeHtml(String(args.project))}</b>.`
        : `⏳ <b>${escapeHtml(status.name)}</b> is still unverified. ${dnsGuidance(status.name)}\n/domain-status ${escapeHtml(String(args.project))} ${escapeHtml(status.name)} for the exact records.`;
    });
  });
  registerConfirmAction("vercel.domainRemove", async (ctx, args) => {
    await runBound(ctx, "domains.remove", args, async (acct) => {
      await vc.removeDomain(acct.token, String(args.project), String(args.domain), scopeFromArgs(args));
      return `🗑 Domain ${escapeHtml(String(args.domain))} removed from ${escapeHtml(String(args.project))}.`;
    });
  });
  registerConfirmAction("vercel.promote", async (ctx, args) => {
    await runBound(ctx, "deployments.promote", args, async (acct) => {
      const r = await vc.promoteDeployment(acct.token, String(args.deploymentId), String(args.alias), scopeFromArgs(args));
      return `🚀 Promoted to production — https://${escapeHtml(r.alias)}`;
    });
  });
  registerConfirmAction("vercel.deploymentCancel", async (ctx, args) => {
    await runBound(ctx, "deployments.cancel", args, async (acct) => {
      await vc.cancelDeployment(acct.token, String(args.deploymentId), scopeFromArgs(args));
      return `🚫 Cancelling deployment <code>${escapeHtml(String(args.deploymentId))}</code>.`;
    });
  });
  registerConfirmAction("vercel.projectDelete", async (ctx, args) => {
    await runBound(ctx, "projects.delete", args, async (acct) => {
      await vc.deleteProject(acct.token, String(args.projectId ?? args.name), scopeFromArgs(args));
      return `🗑 Project <b>${escapeHtml(String(args.name))}</b> deleted.`;
    });
  });

  // Env value intake: the secret arrives as its own message, is deleted
  // at once, then confirmed (target + account bound) before it is set.
  // Registered here so it runs before bot.ts's generic text handler;
  // anything that isn't our pending kind falls through untouched.
  bot.on("text", async (ctx, next) => {
    const text = ctx.message.text;
    if (!ctx.from || text.startsWith("/")) return next();
    const pending = await getPending(ctx.from.id).catch(() => undefined);
    if (pending?.kind !== "vcenvset") return next();
    const data = (pending.data ?? {}) as Record<string, unknown>;
    const project = String(data.project ?? "");
    const key = String(data.key ?? "");
    const target = String(data.target ?? "production");
    let deleted = true;
    try { await ctx.deleteMessage(); } catch { deleted = false; }
    await clearPending(ctx.from.id);
    if (!deleted) {
      return ctx.reply("⚠️ I couldn't delete that message, so I did not save the value. Delete it yourself, rotate the secret if anyone saw it, then run /env set again.");
    }
    const acctLabel = String(data.accountLabel ?? "");
    return askConfirmAction(ctx, {
      kind: "vercel.envSet",
      args: {
        project,
        key,
        value: text,
        target,
        accountId: String(data.accountId ?? ""),
        accountLabel: acctLabel,
        teamId: String(data.teamId ?? ""),
      },
      question:
        `Set env <code>${escapeHtml(key)}</code> on <b>${escapeHtml(project)}</b> (${escapeHtml(target)})? The value stays hidden.` +
        (acctLabel ? `\n👤 Account: <b>${escapeHtml(acctLabel)}</b>` : ""),
      yesLabel: "✅ Yes, set it",
    });
  });

  // Tap-to-act buttons (prefixes documented at top).
  bot.action(/^vc:(dep|logs|promote):([A-Za-z0-9_-]+)$/, async (ctx) => {
    try { await ctx.answerCbQuery(); } catch { /* bot.ts may answer too */ }
    const [, action, id] = ctx.match as unknown as [string, string, string];
    if (action === "dep") return cmdDeployment(ctx, [id]);
    if (action === "logs") return cmdLogs(ctx, [id]);
    return cmdPromote(ctx, [id]);
  });
  bot.action(/^vc:proj:([A-Za-z0-9._-]+)$/, async (ctx) => {
    try { await ctx.answerCbQuery(); } catch { /* ignore */ }
    return cmdProject(ctx, [String(ctx.match?.[1] ?? "")]);
  });
  bot.action(/^vc:team:([A-Za-z0-9._-]+)$/, async (ctx) => {
    try { await ctx.answerCbQuery(); } catch { /* ignore */ }
    return cmdVercelTeam(ctx, [String(ctx.match?.[1] ?? "list")]);
  });

  bot.command("projects", (ctx) => cmdProjects(ctx, argsOf(ctx)));
  bot.command(["create-project", "create_project"], (ctx) => cmdCreateProject(ctx, argsOf(ctx)));
  bot.command("project", (ctx) => cmdProject(ctx, argsOf(ctx)));
  bot.command(["vercel-team", "vercel_team"], (ctx) => cmdVercelTeam(ctx, argsOf(ctx)));
  bot.command("deploy", (ctx) => cmdDeploy(ctx, argsOf(ctx)));
  bot.command("redeploy", (ctx) => cmdRedeploy(ctx, argsOf(ctx)));
  bot.command("rollback", (ctx) => cmdRollback(ctx, argsOf(ctx)));
  bot.command("deployments", (ctx) => cmdDeployments(ctx, argsOf(ctx)));
  bot.command("deployment", (ctx) => cmdDeployment(ctx, argsOf(ctx)));
  bot.command("env", (ctx) => cmdEnv(ctx, argsOf(ctx)));
  bot.command("domains", (ctx) => cmdDomains(ctx, argsOf(ctx)));
  bot.command(["domain-status", "domain_status"], (ctx) => cmdDomainStatus(ctx, argsOf(ctx)));
  bot.command("aliases", (ctx) => cmdAliases(ctx, argsOf(ctx)));
  bot.command(["project-settings", "project_settings"], (ctx) => cmdProjectSettings(ctx, argsOf(ctx)));
  bot.command("protection", (ctx) => cmdProtection(ctx, argsOf(ctx)));
  bot.command("logs", (ctx) => cmdLogs(ctx, argsOf(ctx)));
  bot.command("promote", (ctx) => cmdPromote(ctx, argsOf(ctx)));
  bot.command(["deployment-cancel", "deployment_cancel"], (ctx) => cmdDeploymentCancel(ctx, argsOf(ctx)));
  bot.command(["project-delete", "project_delete"], (ctx) => cmdProjectDelete(ctx, argsOf(ctx)));
  bot.command(["domain-remove", "domain_remove"], (ctx) => cmdDomainRemove(ctx, argsOf(ctx)));
}
