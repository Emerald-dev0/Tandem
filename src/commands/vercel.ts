/**
 * Vercel commands — projects, deployments, env vars, domains, logs.
 *
 * Destructive actions resolve their target first (connection + existence),
 * then ask through persisted confirmations (askConfirmAction /
 * askTypeConfirm) so Confirm taps work across serverless instances.
 * Team scope is per-user, encoded in the connection identity; see
 * providers/vercel.ts and /vercel-team below.
 *
 * Tap-to-act callback prefixes registered here:
 *   vc:dep:<deploymentId>     deployment details
 *   vc:logs:<deploymentId>    build events
 *   vc:promote:<deploymentId> promote flow (still confirms)
 */

import { Telegraf, Context, Markup } from "telegraf";
import * as vc from "../providers/vercel.js";
import * as rd from "../providers/render.js";
import { cmdRestart, resolveService } from "./render.js";
import {
  withProvider,
  escapeHtml,
  fmtAgo,
  comingSoon,
  parseArgs,
  askConfirmAction,
  askTypeConfirm,
  registerConfirmAction,
  type ProviderConn,
} from "./shared.js";
import { providerEnabled } from "../config.js";
import { setPending, saveConnection } from "../store.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

const scopeOf = (conn: ProviderConn): vc.VercelScope => vc.vercelScopeFromIdentity(conn.identity);

/** Persist the resolved scope in confirm args: "" = personal, absent = env fallback. */
function teamArgs(scope: vc.VercelScope): Record<string, unknown> {
  return "teamId" in scope ? { teamId: scope.teamId ?? "" } : {};
}
function scopeFromArgs(args: Record<string, unknown>): vc.VercelScope {
  if (!("teamId" in args)) return {};
  return { teamId: args.teamId === "" || args.teamId == null ? null : String(args.teamId) };
}

function scopeLabel(conn: ProviderConn): string {
  const { teamId } = vc.parseVercelIdentity(conn.identity);
  if (teamId) return `team <code>${escapeHtml(teamId)}</code> (your /vercel-team choice)`;
  if (teamId === null) return "your personal account (your /vercel-team choice)";
  if (process.env.VERCEL_TEAM_ID)
    return `instance-wide team from VERCEL_TEAM_ID — set your own with /vercel-team`;
  return "your personal account — /vercel-team if your projects live in a team";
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
  await withProvider(ctx, "vercel", "projects.list", async (conn) => {
    const projects = await vc.listProjects(conn.token, 25, scopeOf(conn));
    if (!projects.length)
      return `🈳 No Vercel projects in this scope (${scopeLabel(conn)}).`;
    return (
      `▲ <b>Your projects</b> (${projects.length}${projects.length >= 25 ? ", first 25" : ""}) — scope: ${scopeLabel(conn)}\n\n` +
      projects
        .map((p) => `• <code>${escapeHtml(p.name)}</code>${p.framework ? ` (${escapeHtml(p.framework)})` : ""} <i>${fmtAgo(p.updatedAt)}</i>`)
        .join("\n") +
      `\n\n/project <name> · /deploy <name> · /vercel-team`
    );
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
    async (conn) => {
      const scope = scopeOf(conn);
      await askConfirmAction(ctx, {
        kind: "vercel.createProject",
        args: { name, repo: repo ?? "", ...teamArgs(scope) },
        question: `Create Vercel project <b>${escapeHtml(name)}</b>${repo ? ` linked to <code>${escapeHtml(repo)}</code>` : " (no Git repo linked)"} in scope: ${scopeLabel(conn)}?`,
        yesLabel: "✅ Yes, create it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdProject(ctx: Context, args: string[]) {
  const [name] = args;
  if (!name) return ctx.reply("Usage: /project <name>");
  await withProvider(ctx, "vercel", "projects.get", async (conn) => {
    const p = await vc.getProject(conn.token, name, scopeOf(conn));
    return (
      `▲ <b>Project ${escapeHtml(p.name)}</b>\n\n` +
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
      `\n\n/deployments ${escapeHtml(p.name)} · /env ${escapeHtml(p.name)} · /domains ${escapeHtml(p.name)}`
    );
  });
}

/** /vercel-team [list | personal | <team-id-or-slug>] — per-user team scope. */
export async function cmdVercelTeam(ctx: Context, args: string[]) {
  const [choice] = args;
  await withProvider(ctx, "vercel", "teams.scope", async (conn, user) => {
    const current = vc.parseVercelIdentity(conn.identity);
    const teams = await vc.listTeams(conn.token).catch(() => [] as vc.TeamSummary[]);
    const teamList = teams.length
      ? teams.map((t) => `• <code>${escapeHtml(t.slug)}</code>${t.name ? ` (${escapeHtml(t.name)})` : ""} — <code>${escapeHtml(t.id)}</code>`).join("\n")
      : "No teams visible to this token.";
    if (!choice || choice === "list") {
      return (
        `▲ <b>Vercel scope</b>: ${scopeLabel(conn)}\n\n` +
        `Your teams:\n${teamList}\n\n` +
        `/vercel-team <slug-or-id> — use that team\n/vercel-team personal — use your personal account\n\n` +
        `The choice is stored on your connection and applies to every Vercel command. Reconnecting resets it.`
      );
    }
    if (choice === "personal") {
      await saveConnection(
        user.telegramUserId,
        "vercel",
        conn.token,
        vc.encodeVercelIdentity(current.display || conn.identity || "your Vercel account", null),
        conn.authType
      );
      return "✅ Vercel scope set to your <b>personal account</b>. /projects to check.";
    }
    const team = teams.find(
      (t) => t.id === choice || t.slug.toLowerCase() === choice.toLowerCase() || t.name?.toLowerCase() === choice.toLowerCase()
    );
    if (!team)
      return `No team matching <code>${escapeHtml(choice)}</code> is visible to your token, so I didn't change anything.\n\nYour teams:\n${teamList}`;
    await saveConnection(
      user.telegramUserId,
      "vercel",
      conn.token,
      vc.encodeVercelIdentity(current.display || conn.identity || "your Vercel account", team.id),
      conn.authType
    );
    return `✅ Vercel scope set to team <b>${escapeHtml(team.slug)}</b> (<code>${escapeHtml(team.id)}</code>). /projects to check.`;
  });
}

// ── Deployments ────────────────────────────────────────────────────

export async function cmdDeploy(ctx: Context, args: string[]) {
  // NL passes [provider, project, ref]; command form is /deploy <project> [ref]
  let [a, b, c] = args;
  let provider = "vercel";
  if (a === "vercel" || a === "render") {
    provider = a;
    [a, b] = [b, c];
  }
  if (!a) return ctx.reply("Usage: /deploy <project> [ref=main]  (or \"deploy my-app to vercel\")");
  if (provider === "render") {
    if (!providerEnabled("render")) return comingSoon(ctx, "Render");
    // Render has no deploy trigger here; the real action is a restart,
    // with the same resolved-target confirmation as /restart.
    return cmdRestart(ctx, [a]);
  }
  const ref = b ?? "main";
  await withProvider(
    ctx,
    "vercel",
    "deployments.create",
    async (conn) => {
      const scope = scopeOf(conn);
      const p = await vc.getProject(conn.token, a, scope); // resolve before confirming
      if (!p.gitRepo)
        return `Project <b>${escapeHtml(p.name)}</b> has no Git repository connected, so Tandem can't deploy it. Link a repo in the Vercel dashboard first.`;
      await askConfirmAction(ctx, {
        kind: "vercel.deploy",
        args: { project: p.name, ref, ...teamArgs(scope) },
        question:
          `Deploy <b>${escapeHtml(p.name)}</b> to <b>production</b>?\n\n` +
          `repo: <code>${escapeHtml(p.gitRepo)}</code>\nref: <code>${escapeHtml(ref)}</code>\ntarget: <b>production</b> (no preview option)`,
        yesLabel: "🚀 Yes, deploy to production",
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
    async (conn) => {
      const scope = scopeOf(conn);
      const d = await vc.getDeployment(conn.token, deploymentId, scope);
      await askConfirmAction(ctx, {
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
      return withProvider(ctx, "render", "deploys.list", async (conn) => {
        const services = await rd.listServices(conn.token);
        if (!services.length) return "🈳 No Render services.";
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
          `🟣 <b>Deploys</b> — ${escapeHtml(target.name)} (<code>${escapeHtml(target.id)}</code>)\n\n` +
          (deploys
            .map(
              (d) =>
                `• ${escapeHtml(d.status)} ${d.commit ? `<code>${escapeHtml(d.commit)}</code>` : ""} <i>${fmtAgo(d.finishedAt)}</i>\n  <code>${escapeHtml(d.id)}</code>`
            )
            .join("\n") || "🈳 No deploys.") +
          `\n\n/restart ${escapeHtml(target.id)} · /service ${escapeHtml(target.id)}`
        );
      });
    }
    a = b;
    b = "";
  }
  await withProvider(ctx, "vercel", "deployments.list", async (conn) => {
    const list = await vc.listDeployments(conn.token, a || undefined, 15, scopeOf(conn));
    if (!list.length) return "🈳 No deployments.";
    const icon = (s?: string) => (s === "READY" ? "✅" : s === "ERROR" ? "❌" : "🔄");
    const text =
      `☁️ <b>Deployments</b>${a ? ` — ${escapeHtml(a)}` : ""} (${list.length})\n\n` +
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
  await withProvider(ctx, "vercel", "deployments.get", async (conn) => {
    const d = await vc.getDeployment(conn.token, id, scopeOf(conn));
    return (
      `☁️ <b>Deployment</b>\n\n` +
      `id: <code>${escapeHtml(String(d.id))}</code>\n` +
      `url: https://${escapeHtml(d.url)}\n` +
      `state: ${escapeHtml(d.state ?? "")}${d.target ? `\ntarget: ${escapeHtml(d.target)}` : ""}\n` +
      `${d.errorMessage ? `error: ${escapeHtml(d.errorMessage)}\n` : ""}` +
      `\n/logs ${escapeHtml(String(d.id))} · /promote ${escapeHtml(String(d.id))} · /redeploy ${escapeHtml(String(d.id))}`
    );
  });
}

export async function cmdLogs(ctx: Context, args: string[]) {
  const [id] = args;
  if (!id) return ctx.reply("Usage: /logs <deployment-id>");
  await withProvider(ctx, "vercel", "deployments.events", async (conn) => {
    const events = await vc.deploymentEvents(conn.token, id, scopeOf(conn));
    return (
      `📜 <b>Build events</b> (not runtime logs) — <code>${escapeHtml(id)}</code>\n\n` +
      (events
        .map((e: { type?: unknown; text?: unknown }) => `• <code>${escapeHtml(String(e.type ?? ""))}</code> ${escapeHtml(String(e.text ?? "").slice(0, 120))}`)
        .join("\n") || "🈳 No events.")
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
    async (conn) => {
      const scope = scopeOf(conn);
      const d = await vc.getDeployment(conn.token, deploymentId, scope);
      let projectName: string | undefined;
      if (d.projectId) {
        const proj = await vc.getProject(conn.token, d.projectId, scope).catch(() => null);
        projectName = proj?.name;
      }
      const alias = choosePromoteAlias(d.aliases ?? [], projectName) ?? (projectName ? `${projectName}.vercel.app` : undefined);
      if (!alias)
        return "Couldn't determine the production alias for that deployment, so I won't promote it blind. Check the project in Vercel and try /promote again.";
      await askConfirmAction(ctx, {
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
    async (conn) => {
      const scope = scopeOf(conn);
      const d = await vc.getDeployment(conn.token, deploymentId, scope);
      if (["READY", "ERROR", "CANCELED"].includes(String(d.state ?? "").toUpperCase()))
        return `Deployment <code>${escapeHtml(String(d.id))}</code> is already ${escapeHtml(d.state ?? "")} — nothing to cancel.`;
      await askConfirmAction(ctx, {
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
    async (conn) => {
      const scope = scopeOf(conn);
      const p = await vc.getProject(conn.token, name, scope); // resolve before asking
      await askTypeConfirm(ctx, {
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
      return ctx.reply("Usage: /env set <project> <key>\nI'll ask for the value privately — never put it in the command.");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      return ctx.reply(`<code>${escapeHtml(key)}</code> isn't a valid env var name (letters, digits, underscore; no leading digit).`, {
        parse_mode: "HTML",
      });
    if (rest.length) {
      try { await ctx.deleteMessage(); } catch { /* warned below */ }
      return ctx.reply(
        "⚠️ Don't put secret values in a command — they stay in chat history. I tried to delete that message; delete it yourself and rotate the secret if anyone saw it.\n\nRun /env set <project> <key> with no value and I'll ask for it privately."
      );
    }
    if (!ctx.from) return;
    // Connection (and project) checked BEFORE soliciting the secret.
    await withProvider(
      ctx,
      "vercel",
      "env.set",
      async (conn) => {
        const vars = await vc.listEnv(conn.token, project, scopeOf(conn));
        const existing = vars.filter((v) => v.key === key);
        await setPending(ctx.from!.id, {
          kind: `envset:${project}:${key}`,
          startedAt: new Date().toISOString(),
          data: { project, key },
        });
        await ctx.reply(
          `🔐 Send the value for <code>${escapeHtml(key)}</code> on <b>${escapeHtml(project)}</b> (production) as your next message. ` +
            `I'll delete it immediately and ask you to confirm. /cancel to abort.` +
            (existing.length > 1
              ? `\n\n⚠️ <code>${escapeHtml(key)}</code> exists in several targets (${existing.map((v) => escapeHtml(v.target.join("+"))).join(", ")}); the value step updates the first entry Vercel returns. Use the dashboard to target a specific one.`
              : existing.length === 1
                ? `\n\nThis replaces the existing value (${escapeHtml(existing[0].target.join(", "))}).`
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
      async (conn) => {
        const scope = scopeOf(conn);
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
        await askConfirmAction(ctx, {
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
  if (sub && !project) {
    // /env <project>
    return withProvider(ctx, "vercel", "env.list", async (conn) => {
      const vars = await vc.listEnv(conn.token, sub, scopeOf(conn));
      return (
        `🔐 <b>Env vars</b> — ${escapeHtml(sub)} (keys only, values never shown)\n\n` +
        (vars.map((v) => `• <code>${escapeHtml(v.key)}</code> [${escapeHtml(v.target.join(","))}]`).join("\n") || "🈳 No env vars.") +
        `\n\n/env set ${escapeHtml(sub)} <key> — I'll ask for the value privately; never put it in the command.\n/env rm ${escapeHtml(sub)} <key> [target]`
      );
    });
  }
  return ctx.reply("Usage:\n/env <project> — list\n/env set <project> <key> (value asked privately)\n/env rm <project> <key> [target]");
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
    async (conn) => {
      const scope = scopeOf(conn);
      const domains = await vc.listDomains(conn.token, project, scope);
      const found = domains.find((d: { name: string; verified: boolean }) => d.name.toLowerCase() === domain.toLowerCase());
      if (!found)
        return `Domain <b>${escapeHtml(domain)}</b> isn't attached to <b>${escapeHtml(project)}</b>. See /domains ${escapeHtml(project)}.`;
      await askConfirmAction(ctx, {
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
      async (conn) => {
        const scope = scopeOf(conn);
        const p = await vc.getProject(conn.token, project, scope); // resolve first
        await askConfirmAction(ctx, {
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
  await withProvider(ctx, "vercel", "domains.list", async (conn) => {
    const domains = await vc.listDomains(conn.token, parsed.project, scopeOf(conn));
    return (
      `🌐 <b>Domains</b> — ${escapeHtml(parsed.project)}\n\n` +
      (domains
        .map((d: { verified: boolean; name: string; primary?: boolean }) => `${d.verified ? "✅" : "⏳"} ${escapeHtml(d.name)}${d.primary ? " ⭐" : ""}`)
        .join("\n") || "🈳 No custom domains.") +
      `\n\n/domains add ${escapeHtml(parsed.project)} example.com\n/domains remove ${escapeHtml(parsed.project)} example.com`
    );
  });
}

export async function cmdDomainRemove(ctx: Context, args: string[]) {
  const [project, domain] = args;
  if (!project || !domain) return ctx.reply("Usage: /domain-remove <project> <domain>");
  if (!DOMAIN_RE.test(domain)) return ctx.reply(`"${escapeHtml(domain)}" doesn't look like a domain name.`, { parse_mode: "HTML" });
  return askDomainRemove(ctx, project, domain.toLowerCase());
}

// ── Registration: persisted confirm handlers + commands + callbacks ─

export function register(bot: Telegraf) {
  registerConfirmAction("vercel.createProject", async (ctx, args) => {
    await withProvider(ctx, "vercel", "projects.create", async (conn) => {
      const repo = String(args.repo ?? "") || undefined;
      const p = await vc.createProject(conn.token, String(args.name), repo, scopeFromArgs(args));
      return `✅ Project <code>${escapeHtml(p.name)}</code> created${repo ? ` and linked to ${escapeHtml(repo)}` : ""}.\n/deploy ${escapeHtml(p.name)} when ready.`;
    });
  });
  registerConfirmAction("vercel.deploy", async (ctx, args) => {
    await withProvider(ctx, "vercel", "deployments.create", async (conn) => {
      const d = await vc.deploy(conn.token, String(args.project), String(args.ref ?? "main"), scopeFromArgs(args));
      return `🚀 <b>Production deployment started</b> — ${escapeHtml(String(args.project))} from <code>${escapeHtml(String(args.ref ?? "main"))}</code>\n\nhttps://${escapeHtml(d.url)}\nstate: ${escapeHtml(d.state)}\nid: <code>${escapeHtml(d.id)}</code>\n\n/deployment ${escapeHtml(d.id)} for details.`;
    });
  });
  registerConfirmAction("vercel.redeploy", async (ctx, args) => {
    await withProvider(ctx, "vercel", "deployments.restore", async (conn) => {
      const d = await vc.restoreDeployment(conn.token, String(args.deploymentId), scopeFromArgs(args));
      return `♻️ Restored to production: https://${escapeHtml(d.url)} (${escapeHtml(d.state)})\nid: <code>${escapeHtml(d.id)}</code>`;
    });
  });
  registerConfirmAction("vercel.envRemove", async (ctx, args) => {
    await withProvider(ctx, "vercel", "env.remove", async (conn) => {
      await vc.removeEnv(conn.token, String(args.project), String(args.envId), scopeFromArgs(args));
      const targets = Array.isArray(args.targets) ? (args.targets as string[]).join(", ") : "";
      return `🗑 Removed <code>${escapeHtml(String(args.key))}</code>${targets ? ` [${escapeHtml(targets)}]` : ""} from ${escapeHtml(String(args.project))}.`;
    });
  });
  registerConfirmAction("vercel.domainAdd", async (ctx, args) => {
    await withProvider(ctx, "vercel", "domains.add", async (conn) => {
      const d = await vc.addDomain(conn.token, String(args.project), String(args.domain), scopeFromArgs(args));
      return `✅ Domain ${escapeHtml(d.name)} added to ${escapeHtml(String(args.project))}${d.verified ? " (verified)" : ` — not verified yet. ${dnsGuidance(d.name)}`}`;
    });
  });
  registerConfirmAction("vercel.domainRemove", async (ctx, args) => {
    await withProvider(ctx, "vercel", "domains.remove", async (conn) => {
      await vc.removeDomain(conn.token, String(args.project), String(args.domain), scopeFromArgs(args));
      return `🗑 Domain ${escapeHtml(String(args.domain))} removed from ${escapeHtml(String(args.project))}.`;
    });
  });
  registerConfirmAction("vercel.promote", async (ctx, args) => {
    await withProvider(ctx, "vercel", "deployments.promote", async (conn) => {
      const r = await vc.promoteDeployment(conn.token, String(args.deploymentId), String(args.alias), scopeFromArgs(args));
      return `🚀 Promoted to production — https://${escapeHtml(r.alias)}`;
    });
  });
  registerConfirmAction("vercel.deploymentCancel", async (ctx, args) => {
    await withProvider(ctx, "vercel", "deployments.cancel", async (conn) => {
      await vc.cancelDeployment(conn.token, String(args.deploymentId), scopeFromArgs(args));
      return `🚫 Cancelling deployment <code>${escapeHtml(String(args.deploymentId))}</code>.`;
    });
  });
  registerConfirmAction("vercel.projectDelete", async (ctx, args) => {
    await withProvider(ctx, "vercel", "projects.delete", async (conn) => {
      await vc.deleteProject(conn.token, String(args.projectId ?? args.name), scopeFromArgs(args));
      return `🗑 Project <b>${escapeHtml(String(args.name))}</b> deleted.`;
    });
  });

  // Tap-to-act buttons from /deployments (prefixes documented at top).
  bot.action(/^vc:(dep|logs|promote):([A-Za-z0-9_-]+)$/, async (ctx) => {
    try { await ctx.answerCbQuery(); } catch { /* bot.ts may answer too */ }
    const [, action, id] = ctx.match as unknown as [string, string, string];
    if (action === "dep") return cmdDeployment(ctx, [id]);
    if (action === "logs") return cmdLogs(ctx, [id]);
    return cmdPromote(ctx, [id]);
  });

  bot.command("projects", (ctx) => cmdProjects(ctx, argsOf(ctx)));
  bot.command(["create-project", "create_project"], (ctx) => cmdCreateProject(ctx, argsOf(ctx)));
  bot.command("project", (ctx) => cmdProject(ctx, argsOf(ctx)));
  bot.command(["vercel-team", "vercel_team"], (ctx) => cmdVercelTeam(ctx, argsOf(ctx)));
  bot.command("deploy", (ctx) => cmdDeploy(ctx, argsOf(ctx)));
  bot.command("redeploy", (ctx) => cmdRedeploy(ctx, argsOf(ctx)));
  bot.command("deployments", (ctx) => cmdDeployments(ctx, argsOf(ctx)));
  bot.command("deployment", (ctx) => cmdDeployment(ctx, argsOf(ctx)));
  bot.command("env", (ctx) => cmdEnv(ctx, argsOf(ctx)));
  bot.command("domains", (ctx) => cmdDomains(ctx, argsOf(ctx)));
  bot.command("logs", (ctx) => cmdLogs(ctx, argsOf(ctx)));
  bot.command("promote", (ctx) => cmdPromote(ctx, argsOf(ctx)));
  bot.command(["deployment-cancel", "deployment_cancel"], (ctx) => cmdDeploymentCancel(ctx, argsOf(ctx)));
  bot.command(["project-delete", "project_delete"], (ctx) => cmdProjectDelete(ctx, argsOf(ctx)));
  bot.command(["domain-remove", "domain_remove"], (ctx) => cmdDomainRemove(ctx, argsOf(ctx)));
}
