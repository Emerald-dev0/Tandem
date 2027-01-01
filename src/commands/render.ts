/**
 * Render commands — services, deploys, logs, env vars, scale, domains,
 * suspend/resume/delete.
 * Real handlers register only when ENABLE_RENDER=true; otherwise explicit
 * commands get the coming-soon reply. Exported cmd* names are stable for
 * the NLP dispatcher, which must apply the same enable gate.
 *
 * Multi-account: commands act on the ACTIVE Render account only, label
 * it in headers/confirmations, and bind confirmations to that accountId
 * (the confirmed run executes on that account even if active changed).
 *
 * Tap-to-act callbacks: rd:svc:<serviceId> service details.
 */

import { Telegraf, Context, Markup } from "telegraf";
import * as rd from "../providers/render.js";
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
import { setPending, getPending, clearPending, getConnection, logActivity } from "../store.js";
import { checkLimit } from "../ratelimit.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

const enabled = (ctx: Context): boolean => {
  if (providerEnabled("render")) return true;
  void comingSoon(ctx, "Render");
  return false;
};

type Acct = NonNullable<Awaited<ReturnType<typeof getConnection>>>;

async function activeAcct(userId: number): Promise<Acct | undefined> {
  return getConnection(userId, "render");
}
const acctLine = (a?: Acct): string => (a ? `\n👤 Account: <b>${escapeHtml(a.label)}</b>` : "");

async function askBoundConfirm(
  ctx: Context,
  acct: Acct | undefined,
  opts: { kind: string; args: Record<string, unknown>; question: string; yesLabel: string }
) {
  return askConfirmAction(ctx, {
    ...opts,
    args: { accountId: acct?.accountId ?? "", accountLabel: acct?.label ?? "", ...opts.args },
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
    args: { accountId: acct?.accountId ?? "", accountLabel: acct?.label ?? "", ...opts.args },
    prompt: opts.prompt + acctLine(acct),
  });
}

/** Execute a confirmed action on the account it was confirmed for. */
async function runBound(
  ctx: Context,
  action: string,
  args: Record<string, unknown>,
  fn: (acct: Acct) => Promise<string>
): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!providerEnabled("render")) return void comingSoon(ctx, "Render");
  const limit = checkLimit(userId, "providerCalls");
  if (!limit.ok) {
    await ctx.reply(`⏳ Provider calls are rate limited — try again in ${limit.retryAfterSec}s.`);
    return;
  }
  const boundId = typeof args.accountId === "string" && args.accountId ? args.accountId : undefined;
  const acct = await getConnection(userId, "render", boundId);
  if (!acct) {
    await ctx.reply(
      `❌ That Render account${args.accountLabel ? ` (<b>${escapeHtml(String(args.accountLabel))}</b>)` : ""} is no longer connected, so nothing was done.`,
      { parse_mode: "HTML" }
    );
    return;
  }
  try {
    const text = await fn(acct);
    await logActivity(userId, "render", action).catch(() => {});
    await ctx.reply(text + acctLine(acct), {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    await ctx.reply(formatError(err), { parse_mode: "HTML" });
  }
}

/**
 * Resolve a service by exact id, else exact name. Several services can
 * share a name, so a name hit is only usable when it is unique.
 */
export function resolveService(
  services: rd.ServiceSummary[],
  idOrName: string
): { kind: "none" | "one" | "many"; matches: rd.ServiceSummary[] } {
  const needle = String(idOrName ?? "").trim();
  if (!needle) return { kind: "none", matches: [] };
  const byId = services.filter((s) => s.id === needle);
  if (byId.length === 1) return { kind: "one", matches: byId };
  const byName = services.filter((s) => s.name.toLowerCase() === needle.toLowerCase());
  if (byName.length === 0) return { kind: "none", matches: [] };
  if (byName.length === 1) return { kind: "one", matches: byName };
  return { kind: "many", matches: byName };
}

function ambiguousText(idOrName: string, matches: rd.ServiceSummary[]): string {
  return (
    `Several Render services are named <b>${escapeHtml(idOrName)}</b> — I won't guess. Use the id:\n\n` +
    matches.map((s) => `• <code>${escapeHtml(s.id)}</code> (${escapeHtml(s.type)})${s.url ? ` ${escapeHtml(s.url)}` : ""}`).join("\n") +
    `\n\n/service <id> · /restart <id>`
  );
}

/**
 * Resolve id-or-name to a service, replying with the ambiguity/none
 * text (returned as a string) instead of guessing. A raw id past the
 * list cap is fetched directly so it still resolves.
 */
async function resolveTarget(
  token: string,
  idOrName: string
): Promise<{ svc: rd.ServiceSummary } | { error: string }> {
  const services = await rd.listServices(token);
  const resolved = resolveService(services, idOrName);
  if (resolved.kind === "many") return { error: ambiguousText(idOrName, resolved.matches) };
  if (resolved.kind === "one") return { svc: resolved.matches[0] };
  try {
    return { svc: await rd.getService(token, idOrName) };
  } catch {
    return { error: `No Render service matching <code>${escapeHtml(idOrName)}</code> on this account. See /services.` };
  }
}

export async function cmdServices(ctx: Context, _args: string[] = []) {
  if (!enabled(ctx)) return;
  await withProvider(ctx, "render", "services.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const services = await rd.listServices(conn.token);
    if (!services.length) return `🈳 No Render services.${acctLine(acct)}`;
    const text =
      `🟣 <b>Your services</b> (${services.length}${services.length >= 50 ? ", first 50" : ""})${acctLine(acct)}\n\n` +
      services
        .map(
          (s) =>
            `• <b>${escapeHtml(s.name)}</b> (${escapeHtml(s.type)})${s.suspended ? " ⏸ suspended" : s.status ? ` [${escapeHtml(s.status)}]` : ""}\n` +
            `  <code>${escapeHtml(s.id)}</code>${s.url ? `\n  ${escapeHtml(s.url)}` : ""}`
        )
        .join("\n") +
      `\n\n/service <id> · /service-deploy <id> · /service-logs <id> · /restart <id>`;
    const buttons = services
      .slice(0, 8)
      .filter((s) => /^[A-Za-z0-9_-]{1,50}$/.test(s.id))
      .map((s) => [Markup.button.callback(`🟣 ${s.name}`, `rd:svc:${s.id}`)]);
    return buttons.length
      ? { text, extra: { reply_markup: Markup.inlineKeyboard(buttons).reply_markup } }
      : text;
  });
}

/** /service and /service-status are the same screen — one handler, two names. */
export async function cmdService(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id] = args;
  if (!id) return ctx.reply("Usage: /service <service-id-or-name>\nIds are shown by /services.");
  await withProvider(ctx, "render", "services.get", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const target = await resolveTarget(conn.token, id);
    if ("error" in target) return target.error + acctLine(acct);
    const s = await rd.serviceStatus(conn.token, target.svc.id);
    return (
      `🟣 <b>${escapeHtml(s.name)}</b>${acctLine(acct)}\n\n` +
      `id: <code>${escapeHtml(s.id)}</code>\n` +
      `type: ${escapeHtml(s.type)}${s.env ? ` (${escapeHtml(s.env)})` : ""}${s.plan ? ` · plan: ${escapeHtml(s.plan)}` : ""}${s.numInstances ? ` · instances: ${s.numInstances}` : ""}\n` +
      `status: ${s.suspended ? "⏸ suspended" : escapeHtml(s.status ?? "unknown")}\n` +
      `${s.region ? `region: ${escapeHtml(s.region)}\n` : ""}` +
      `${s.url ? `url: ${escapeHtml(s.url)}\n` : ""}` +
      `${s.repo ? `repo: ${escapeHtml(s.repo)}${s.branch ? ` (${escapeHtml(s.branch)})` : ""}\n` : ""}` +
      (s.latestDeploy
        ? `\nlast deploy: ${escapeHtml(s.latestDeploy.status)}${s.latestDeploy.commit ? ` <code>${escapeHtml(s.latestDeploy.commit)}</code>` : ""} <i>${fmtAgo(s.latestDeploy.finishedAt)}</i>`
        : "") +
      `\n\n/service-deploy ${escapeHtml(s.id)} · /service-logs ${escapeHtml(s.id)} · /service-env ${escapeHtml(s.id)} · /restart ${escapeHtml(s.id)}`
    );
  });
}

export const cmdServiceStatus = cmdService;

export async function cmdCreateService(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [name, repo, branch] = args;
  if (!name || !repo) return ctx.reply("Usage: /create-service <name> <github-owner/repo> [branch=main]");
  const repoPath = repo.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoPath))
    return ctx.reply("Repo must look like <code>owner/repo</code> (a GitHub repo).", { parse_mode: "HTML" });
  const ref = branch ?? "main";
  await withProvider(
    ctx,
    "render",
    "services.create",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const existing = (await rd.listServices(conn.token).catch(() => [])).filter(
        (s) => s.name.toLowerCase() === name.toLowerCase()
      );
      await askBoundConfirm(ctx, acct, {
        kind: "render.createService",
        args: { name, repo: repoPath, branch: ref },
        question:
          `Create Render web service <b>${escapeHtml(name)}</b> from <code>${escapeHtml(repoPath)}</code> (branch <code>${escapeHtml(ref)}</code>, Node, auto-deploy on)?\n\n` +
          `💸 <b>Paid plan warning:</b> this uses Render's <b>starter</b> plan, which is billed monthly per service until you delete it. Tandem does not create free-tier services.` +
          (existing.length
            ? `\n\n⚠️ A service named <b>${escapeHtml(name)}</b> already exists (<code>${escapeHtml(existing[0].id)}</code>) — creating another is allowed but easy to confuse.`
            : ""),
        yesLabel: "✅ Yes, create it (paid starter)",
      });
    },
    { logActivity: false }
  );
}

export async function cmdRestart(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id] = args;
  if (!id) return ctx.reply("Usage: /restart <service-id-or-name>\nIds are shown by /services.");
  await withProvider(
    ctx,
    "render",
    "services.restart",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const target = await resolveTarget(conn.token, id);
      if ("error" in target) return target.error + acctLine(acct);
      const svc = target.svc;
      await askBoundConfirm(ctx, acct, {
        kind: "render.restart",
        args: { serviceId: svc.id, serviceName: svc.name },
        question:
          `Restart Render service <b>${escapeHtml(svc.name)}</b> (<code>${escapeHtml(svc.id)}</code>)?\n` +
          `It will be briefly unavailable. This restarts the current deploy — it does not deploy new code (that's /service-deploy).`,
        yesLabel: "♻️ Yes, restart it",
      });
    },
    { logActivity: false }
  );
}

// ── Deploy trigger, logs ────────────────────────────────────────────

/** /service-deploy <service> [clear-cache] — also /deploy render <service>. */
export async function cmdServiceDeploy(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id, flag] = args;
  if (!id) return ctx.reply("Usage: /service-deploy <service-id-or-name> [clear-cache]");
  const clearCache = flag === "clear-cache" || flag === "clear";
  if (flag && !clearCache) return ctx.reply("Usage: /service-deploy <service-id-or-name> [clear-cache]");
  await withProvider(
    ctx,
    "render",
    "deploys.trigger",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const target = await resolveTarget(conn.token, id);
      if ("error" in target) return target.error + acctLine(acct);
      const svc = target.svc;
      await askBoundConfirm(ctx, acct, {
        kind: "render.deploy",
        args: { serviceId: svc.id, serviceName: svc.name, clearCache },
        question:
          `Deploy <b>${escapeHtml(svc.name)}</b> (<code>${escapeHtml(svc.id)}</code>) now?` +
          `${svc.repo ? `\nrepo: ${escapeHtml(svc.repo)}${svc.branch ? ` (branch <code>${escapeHtml(svc.branch)}</code>)` : ""}` : ""}` +
          (clearCache ? `\nBuild cache will be <b>cleared</b> first (slower build).` : ""),
        yesLabel: "🚀 Yes, deploy it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdServiceLogs(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id] = args;
  if (!id) return ctx.reply("Usage: /service-logs <service-id-or-name>");
  await withProvider(ctx, "render", "services.logs", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const target = await resolveTarget(conn.token, id);
    if ("error" in target) return target.error + acctLine(acct);
    const lines = await rd.serviceLogs(conn.token, target.svc.id, 40);
    return (
      `📜 <b>Logs</b> — ${escapeHtml(target.svc.name)} (<code>${escapeHtml(target.svc.id)}</code>)${acctLine(acct)}\n\n` +
      (lines.length
        ? lines
            .slice(-30)
            .map((l) => `<code>${escapeHtml((l.timestamp ?? "").slice(11, 19))}</code> ${escapeHtml(l.message.slice(0, 180))}`)
            .join("\n") +
          (lines.length > 30 ? `\n\n<i>Showing the last 30 of ${lines.length} lines fetched.</i>` : "")
        : "🈳 No log lines returned (service may be suspended or just started).")
    );
  });
}

// ── Env vars ────────────────────────────────────────────────────────

/**
 * /service-env <service>            list keys (values never shown)
 * /service-env set <service> <key>  value asked privately
 * /service-env rm <service> <key>   confirm, then delete
 */
export async function cmdServiceEnv(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [sub, service, key, ...rest] = args;
  if (sub === "set") {
    if (!service || !key)
      return ctx.reply("Usage: /service-env set <service> <key>\nI'll ask for the value privately — never put it in the command.");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      return ctx.reply(`<code>${escapeHtml(key)}</code> isn't a valid env var name.`, { parse_mode: "HTML" });
    if (rest.length) {
      try { await ctx.deleteMessage(); } catch { /* warned below */ }
      return ctx.reply(
        "⚠️ Don't put secret values in a command — they stay in chat history. I tried to delete that message; delete it yourself and rotate the secret if anyone saw it.\n\nRun /service-env set <service> <key> with no value and I'll ask for it privately."
      );
    }
    if (!ctx.from) return;
    await withProvider(
      ctx,
      "render",
      "env.set",
      async (conn, user) => {
        const acct = await activeAcct(user.telegramUserId);
        const target = await resolveTarget(conn.token, service);
        if ("error" in target) return target.error + acctLine(acct);
        const vars = await rd.listEnvVars(conn.token, target.svc.id);
        const exists = vars.some((v) => v.key === key);
        await setPending(ctx.from!.id, {
          kind: "renderenvset",
          startedAt: new Date().toISOString(),
          data: {
            serviceId: target.svc.id,
            serviceName: target.svc.name,
            key,
            accountId: acct?.accountId ?? "",
            accountLabel: acct?.label ?? "",
          },
        });
        await ctx.reply(
          `🔐 Send the value for <code>${escapeHtml(key)}</code> on <b>${escapeHtml(target.svc.name)}</b> as your next message. ` +
            `I'll delete it immediately and ask you to confirm. /cancel to abort.${acctLine(acct)}` +
            (exists ? `\n\nThis replaces the existing value. Render redeploys on env change for most services.` : ""),
          { parse_mode: "HTML" }
        );
      },
      { logActivity: false }
    );
    return;
  }
  if (sub === "rm") {
    if (!service || !key) return ctx.reply("Usage: /service-env rm <service> <key>");
    await withProvider(
      ctx,
      "render",
      "env.delete",
      async (conn, user) => {
        const acct = await activeAcct(user.telegramUserId);
        const target = await resolveTarget(conn.token, service);
        if ("error" in target) return target.error + acctLine(acct);
        const vars = await rd.listEnvVars(conn.token, target.svc.id);
        if (!vars.some((v) => v.key === key))
          return `No env var <code>${escapeHtml(key)}</code> on <b>${escapeHtml(target.svc.name)}</b>. See /service-env ${escapeHtml(target.svc.id)}.${acctLine(acct)}`;
        await askBoundConfirm(ctx, acct, {
          kind: "render.envDelete",
          args: { serviceId: target.svc.id, serviceName: target.svc.name, key },
          question: `Delete env var <code>${escapeHtml(key)}</code> from <b>${escapeHtml(target.svc.name)}</b>? The service may redeploy without it.`,
          yesLabel: `🗑 Yes, delete ${key}`,
        });
      },
      { logActivity: false }
    );
    return;
  }
  if (sub && !service) {
    return withProvider(ctx, "render", "env.list", async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const target = await resolveTarget(conn.token, sub);
      if ("error" in target) return target.error + acctLine(acct);
      const vars = await rd.listEnvVars(conn.token, target.svc.id);
      return (
        `🔐 <b>Env vars</b> — ${escapeHtml(target.svc.name)} (keys only, values never shown)${acctLine(acct)}\n\n` +
        (vars.map((v) => `• <code>${escapeHtml(v.key)}</code>${v.hasValue ? "" : " (empty)"}`).join("\n") || "🈳 No env vars.") +
        `\n\n/service-env set ${escapeHtml(target.svc.id)} <key> — value asked privately\n/service-env rm ${escapeHtml(target.svc.id)} <key>`
      );
    });
  }
  return ctx.reply(
    "Usage:\n/service-env <service> — list keys\n/service-env set <service> <key> (value asked privately)\n/service-env rm <service> <key>"
  );
}

// ── Scale, domains, suspend/resume, delete ──────────────────────────

export async function cmdScale(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id, countArg] = args;
  const count = Number(countArg);
  if (!id || !Number.isInteger(count) || count < 1 || count > 50)
    return ctx.reply("Usage: /scale <service-id-or-name> <instances 1-50>");
  await withProvider(
    ctx,
    "render",
    "services.scale",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const target = await resolveTarget(conn.token, id);
      if ("error" in target) return target.error + acctLine(acct);
      const svc = target.svc;
      await askBoundConfirm(ctx, acct, {
        kind: "render.scale",
        args: { serviceId: svc.id, serviceName: svc.name, numInstances: count },
        question:
          `Scale <b>${escapeHtml(svc.name)}</b> (<code>${escapeHtml(svc.id)}</code>) to <b>${count}</b> instance(s)?` +
          `${svc.numInstances ? `\nCurrently: ${svc.numInstances} instance(s).` : ""}` +
          `\n💸 Billing is per instance on paid plans — ${count} instance(s) cost roughly ${count}× one.`,
        yesLabel: `📈 Yes, scale to ${count}`,
      });
    },
    { logActivity: false }
  );
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/**
 * /service-domains <service>                  list
 * /service-domains add <service> <domain>
 * /service-domains remove <service> <domain>
 */
export async function cmdServiceDomains(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [a, b, c] = args;
  if (a === "add" || a === "remove") {
    if (!b || !c) return ctx.reply(`Usage: /service-domains ${a} <service> <domain>`);
    if (!DOMAIN_RE.test(c)) return ctx.reply(`"${escapeHtml(c)}" doesn't look like a domain name.`, { parse_mode: "HTML" });
    const domain = c.toLowerCase();
    await withProvider(
      ctx,
      "render",
      a === "add" ? "domains.add" : "domains.delete",
      async (conn, user) => {
        const acct = await activeAcct(user.telegramUserId);
        const target = await resolveTarget(conn.token, b);
        if ("error" in target) return target.error + acctLine(acct);
        const svc = target.svc;
        if (a === "add") {
          await askBoundConfirm(ctx, acct, {
            kind: "render.domainAdd",
            args: { serviceId: svc.id, serviceName: svc.name, domain },
            question: `Add custom domain <b>${escapeHtml(domain)}</b> to <b>${escapeHtml(svc.name)}</b>? You'll still need the DNS record Render shows after adding.`,
            yesLabel: "✅ Yes, add it",
          });
        } else {
          const domains = await rd.listCustomDomains(conn.token, svc.id);
          const found = domains.find((d) => d.name.toLowerCase() === domain);
          if (!found)
            return `Domain <b>${escapeHtml(domain)}</b> isn't attached to <b>${escapeHtml(svc.name)}</b>. See /service-domains ${escapeHtml(svc.id)}.${acctLine(acct)}`;
          await askBoundConfirm(ctx, acct, {
            kind: "render.domainDelete",
            args: { serviceId: svc.id, serviceName: svc.name, domainId: found.id, domain: found.name },
            question: `Remove custom domain <b>${escapeHtml(found.name)}</b> (${escapeHtml(found.verificationStatus ?? "status unknown")}) from <b>${escapeHtml(svc.name)}</b>? It will stop serving this service.`,
            yesLabel: "🗑 Yes, remove it",
          });
        }
      },
      { logActivity: false }
    );
    return;
  }
  if (!a || b) return ctx.reply("Usage:\n/service-domains <service> — list\n/service-domains add <service> <domain>\n/service-domains remove <service> <domain>");
  await withProvider(ctx, "render", "domains.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const target = await resolveTarget(conn.token, a);
    if ("error" in target) return target.error + acctLine(acct);
    const domains = await rd.listCustomDomains(conn.token, target.svc.id);
    return (
      `🌐 <b>Custom domains</b> — ${escapeHtml(target.svc.name)}${acctLine(acct)}\n\n` +
      (domains
        .map(
          (d) =>
            `${d.verificationStatus === "verified" ? "✅ verified" : `⏳ ${escapeHtml(d.verificationStatus ?? "pending")}`} ${escapeHtml(d.name)}${d.redirectForName ? ` (redirect for ${escapeHtml(d.redirectForName)})` : ""}`
        )
        .join("\n") || "🈳 No custom domains.") +
      `\n\n/service-domains add ${escapeHtml(target.svc.id)} example.com\n/service-domains remove ${escapeHtml(target.svc.id)} example.com`
    );
  });
}

export async function cmdSuspend(ctx: Context, args: string[]) {
  return suspendResume(ctx, args, "suspend");
}
export async function cmdResume(ctx: Context, args: string[]) {
  return suspendResume(ctx, args, "resume");
}

async function suspendResume(ctx: Context, args: string[], verb: "suspend" | "resume") {
  if (!enabled(ctx)) return;
  const [id] = args;
  if (!id) return ctx.reply(`Usage: /${verb} <service-id-or-name>`);
  await withProvider(
    ctx,
    "render",
    verb === "suspend" ? "services.suspend" : "services.resume",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const target = await resolveTarget(conn.token, id);
      if ("error" in target) return target.error + acctLine(acct);
      const svc = target.svc;
      if (verb === "suspend" && svc.suspended)
        return `<b>${escapeHtml(svc.name)}</b> is already suspended.${acctLine(acct)}`;
      if (verb === "resume" && svc.suspended === false)
        return `<b>${escapeHtml(svc.name)}</b> isn't suspended.${acctLine(acct)}`;
      await askBoundConfirm(ctx, acct, {
        kind: verb === "suspend" ? "render.suspend" : "render.resume",
        args: { serviceId: svc.id, serviceName: svc.name },
        question:
          verb === "suspend"
            ? `Suspend <b>${escapeHtml(svc.name)}</b> (<code>${escapeHtml(svc.id)}</code>)? It stops serving traffic until you /resume it.`
            : `Resume <b>${escapeHtml(svc.name)}</b> (<code>${escapeHtml(svc.id)}</code>)? It starts serving traffic again.`,
        yesLabel: verb === "suspend" ? "⏸ Yes, suspend it" : "▶️ Yes, resume it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdServiceDelete(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id] = args;
  if (!id) return ctx.reply("Usage: /service-delete <service-id-or-name>");
  await withProvider(
    ctx,
    "render",
    "services.delete",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const target = await resolveTarget(conn.token, id);
      if ("error" in target) return target.error + acctLine(acct);
      const svc = target.svc;
      await askBoundTypeConfirm(ctx, acct, {
        kind: "render.serviceDelete",
        args: { serviceId: svc.id, serviceName: svc.name },
        expected: svc.name,
        prompt:
          `🚨 Permanently delete Render service <b>${escapeHtml(svc.name)}</b> (<code>${escapeHtml(svc.id)}</code>, ${escapeHtml(svc.type)}${svc.plan ? `, ${escapeHtml(svc.plan)} plan` : ""})` +
          `${svc.url ? ` at ${escapeHtml(svc.url)}` : ""}? Its deploys, env vars and domains go with it. This cannot be undone.`,
      });
    },
    { logActivity: false }
  );
}

// ── Registration ────────────────────────────────────────────────────

const RENDER_COMMANDS: [string | string[], (ctx: Context) => Promise<unknown>][] = [
  ["services", (ctx) => cmdServices(ctx, argsOf(ctx))],
  ["service", (ctx) => cmdService(ctx, argsOf(ctx))],
  [["create-service", "create_service"], (ctx) => cmdCreateService(ctx, argsOf(ctx))],
  ["restart", (ctx) => cmdRestart(ctx, argsOf(ctx))],
  [["service-status", "service_status"], (ctx) => cmdService(ctx, argsOf(ctx))],
  [["service-deploy", "service_deploy"], (ctx) => cmdServiceDeploy(ctx, argsOf(ctx))],
  [["service-logs", "service_logs"], (ctx) => cmdServiceLogs(ctx, argsOf(ctx))],
  [["service-env", "service_env"], (ctx) => cmdServiceEnv(ctx, argsOf(ctx))],
  ["scale", (ctx) => cmdScale(ctx, argsOf(ctx))],
  [["service-domains", "service_domains"], (ctx) => cmdServiceDomains(ctx, argsOf(ctx))],
  ["suspend", (ctx) => cmdSuspend(ctx, argsOf(ctx))],
  ["resume", (ctx) => cmdResume(ctx, argsOf(ctx))],
  [["service-delete", "service_delete"], (ctx) => cmdServiceDelete(ctx, argsOf(ctx))],
];

export function register(bot: Telegraf) {
  registerConfirmAction("render.createService", async (ctx, args) => {
    await runBound(ctx, "services.create", args, async (acct) => {
      const s = await rd.createService(acct.token, {
        name: String(args.name ?? ""),
        repo: `https://github.com/${String(args.repo ?? "")}`,
        branch: String(args.branch ?? "main"),
      });
      return (
        `✅ Service <b>${escapeHtml(s.name)}</b> created on the paid starter plan.\n` +
        `id: <code>${escapeHtml(s.id)}</code>${s.url ? `\n${escapeHtml(s.url)}` : ""}\n\n/service ${escapeHtml(s.id)}`
      );
    });
  });
  registerConfirmAction("render.restart", async (ctx, args) => {
    await runBound(ctx, "services.restart", args, async (acct) => {
      await rd.restartService(acct.token, String(args.serviceId));
      return `♻️ Restarting <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b> (<code>${escapeHtml(String(args.serviceId))}</code>) — give it ~30 seconds.`;
    });
  });
  registerConfirmAction("render.deploy", async (ctx, args) => {
    await runBound(ctx, "deploys.trigger", args, async (acct) => {
      const d = await rd.triggerDeploy(acct.token, String(args.serviceId), {
        clearCache: Boolean(args.clearCache),
      });
      return (
        `🚀 Deploy started for <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b>${args.clearCache ? " (cache cleared)" : ""}.\n` +
        `deploy: <code>${escapeHtml(d.id)}</code> [${escapeHtml(d.status)}]\n\n/deployments render ${escapeHtml(String(args.serviceId))} · /service-logs ${escapeHtml(String(args.serviceId))}`
      );
    });
  });
  registerConfirmAction("render.envSet", async (ctx, args) => {
    await runBound(ctx, "env.set", args, async (acct) => {
      await rd.setEnvVar(acct.token, String(args.serviceId), String(args.key), String(args.value ?? ""));
      return `✅ Env <code>${escapeHtml(String(args.key))}</code> set on <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b>. Render redeploys on env change for most services.`;
    });
  });
  registerConfirmAction("render.envDelete", async (ctx, args) => {
    await runBound(ctx, "env.delete", args, async (acct) => {
      await rd.deleteEnvVar(acct.token, String(args.serviceId), String(args.key));
      return `🗑 Removed <code>${escapeHtml(String(args.key))}</code> from <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b>.`;
    });
  });
  registerConfirmAction("render.scale", async (ctx, args) => {
    await runBound(ctx, "services.scale", args, async (acct) => {
      const s = await rd.scaleService(acct.token, String(args.serviceId), Number(args.numInstances));
      return `📈 <b>${escapeHtml(s.name)}</b> scaled to <b>${s.numInstances}</b> instance(s).`;
    });
  });
  registerConfirmAction("render.domainAdd", async (ctx, args) => {
    await runBound(ctx, "domains.add", args, async (acct) => {
      const d = await rd.addCustomDomain(acct.token, String(args.serviceId), String(args.domain));
      return (
        `✅ Domain <b>${escapeHtml(d.name)}</b> added to <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b>` +
        `${d.verificationStatus ? ` [${escapeHtml(d.verificationStatus)}]` : ""}.\n` +
        `Add the DNS record Render shows in the dashboard (usually a CNAME to your .onrender.com host), then check /service-domains ${escapeHtml(String(args.serviceId))}.`
      );
    });
  });
  registerConfirmAction("render.domainDelete", async (ctx, args) => {
    await runBound(ctx, "domains.delete", args, async (acct) => {
      await rd.deleteCustomDomain(acct.token, String(args.serviceId), String(args.domainId));
      return `🗑 Domain <b>${escapeHtml(String(args.domain))}</b> removed from <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b>.`;
    });
  });
  registerConfirmAction("render.suspend", async (ctx, args) => {
    await runBound(ctx, "services.suspend", args, async (acct) => {
      await rd.suspendService(acct.token, String(args.serviceId));
      return `⏸ <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b> suspended. /resume ${escapeHtml(String(args.serviceId))} to bring it back.`;
    });
  });
  registerConfirmAction("render.resume", async (ctx, args) => {
    await runBound(ctx, "services.resume", args, async (acct) => {
      await rd.resumeService(acct.token, String(args.serviceId));
      return `▶️ <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b> resuming — give it a moment.`;
    });
  });
  registerConfirmAction("render.serviceDelete", async (ctx, args) => {
    await runBound(ctx, "services.delete", args, async (acct) => {
      await rd.deleteService(acct.token, String(args.serviceId));
      return `🗑 Service <b>${escapeHtml(String(args.serviceName ?? args.serviceId))}</b> deleted.`;
    });
  });

  // Env value intake (see vercel.ts for the pattern): secret message is
  // deleted at once, then confirmed account-bound before it is set.
  bot.on("text", async (ctx, next) => {
    const text = ctx.message.text;
    if (!ctx.from || text.startsWith("/")) return next();
    const pending = await getPending(ctx.from.id).catch(() => undefined);
    if (pending?.kind !== "renderenvset") return next();
    const data = (pending.data ?? {}) as Record<string, unknown>;
    let deleted = true;
    try { await ctx.deleteMessage(); } catch { deleted = false; }
    await clearPending(ctx.from.id);
    if (!deleted) {
      return ctx.reply("⚠️ I couldn't delete that message, so I did not save the value. Delete it yourself, rotate the secret if anyone saw it, then run /service-env set again.");
    }
    if (!providerEnabled("render")) return comingSoon(ctx, "Render");
    const acctLabel = String(data.accountLabel ?? "");
    return askConfirmAction(ctx, {
      kind: "render.envSet",
      args: {
        serviceId: String(data.serviceId ?? ""),
        serviceName: String(data.serviceName ?? ""),
        key: String(data.key ?? ""),
        value: text,
        accountId: String(data.accountId ?? ""),
        accountLabel: acctLabel,
      },
      question:
        `Set env <code>${escapeHtml(String(data.key ?? ""))}</code> on <b>${escapeHtml(String(data.serviceName ?? ""))}</b>? The value stays hidden.` +
        (acctLabel ? `\n👤 Account: <b>${escapeHtml(acctLabel)}</b>` : ""),
      yesLabel: "✅ Yes, set it",
    });
  });

  bot.action(/^rd:svc:([A-Za-z0-9_-]+)$/, async (ctx) => {
    try { await ctx.answerCbQuery(); } catch { /* ignore */ }
    if (!providerEnabled("render")) return comingSoon(ctx, "Render");
    return cmdService(ctx, [String(ctx.match?.[1] ?? "")]);
  });

  if (!providerEnabled("render")) {
    const soon = (ctx: Context) => comingSoon(ctx, "Render");
    for (const [name] of RENDER_COMMANDS) bot.command(name as never, soon);
    return;
  }
  for (const [name, handler] of RENDER_COMMANDS) bot.command(name as never, handler as never);
}
