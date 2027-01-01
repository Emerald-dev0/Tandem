/**
 * Render commands — services, deploys, restarts.
 * Real handlers register only when ENABLE_RENDER=true; otherwise explicit
 * commands get the coming-soon reply. Exported cmd* names are stable for
 * the NLP dispatcher, which must apply the same enable gate.
 */

import { Telegraf, Context } from "telegraf";
import * as rd from "../providers/render.js";
import {
  withProvider,
  escapeHtml,
  fmtAgo,
  comingSoon,
  parseArgs,
  askConfirmAction,
  registerConfirmAction,
} from "./shared.js";
import { providerEnabled } from "../config.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

const enabled = (ctx: Context): boolean => {
  if (providerEnabled("render")) return true;
  void comingSoon(ctx, "Render");
  return false;
};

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

export async function cmdServices(ctx: Context, _args: string[] = []) {
  if (!enabled(ctx)) return;
  await withProvider(ctx, "render", "services.list", async (conn) => {
    const services = await rd.listServices(conn.token);
    if (!services.length) return "🈳 No Render services.";
    return (
      `🟣 <b>Your services</b> (${services.length}${services.length >= 50 ? ", first 50" : ""})\n\n` +
      services
        .map(
          (s) =>
            `• <b>${escapeHtml(s.name)}</b> (${escapeHtml(s.type)})${s.status ? ` [${escapeHtml(s.status)}]` : ""}\n` +
            `  <code>${escapeHtml(s.id)}</code>${s.url ? `\n  ${escapeHtml(s.url)}` : ""}`
        )
        .join("\n") +
      `\n\n/service <id> · /restart <id> · /deployments render <id>`
    );
  });
}

/** /service and /service-status are the same screen — one handler, two names. */
export async function cmdService(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [id] = args;
  if (!id) return ctx.reply("Usage: /service <service-id-or-name>\nIds are shown by /services.");
  await withProvider(ctx, "render", "services.get", async (conn) => {
    const services = await rd.listServices(conn.token);
    const resolved = resolveService(services, id);
    if (resolved.kind === "many") return ambiguousText(id, resolved.matches);
    // Not in the list (past the cap, or a raw id): try the API directly.
    const targetId = resolved.kind === "one" ? resolved.matches[0].id : id;
    const s = await rd.serviceStatus(conn.token, targetId);
    return (
      `🟣 <b>${escapeHtml(s.name)}</b>\n\n` +
      `id: <code>${escapeHtml(s.id)}</code>\n` +
      `type: ${escapeHtml(s.type)}${s.env ? ` (${escapeHtml(s.env)})` : ""}${s.plan ? ` · plan: ${escapeHtml(s.plan)}` : ""}\n` +
      `status: ${escapeHtml(s.status ?? "unknown")}\n` +
      `${s.url ? `url: ${escapeHtml(s.url)}\n` : ""}` +
      `${s.repo ? `repo: ${escapeHtml(s.repo)}${s.branch ? ` (${escapeHtml(s.branch)})` : ""}\n` : ""}` +
      (s.latestDeploy
        ? `\nlast deploy: ${escapeHtml(s.latestDeploy.status)}${s.latestDeploy.commit ? ` <code>${escapeHtml(s.latestDeploy.commit)}</code>` : ""} <i>${fmtAgo(s.latestDeploy.finishedAt)}</i>`
        : "") +
      `\n\n/restart ${escapeHtml(s.id)} · /deployments render ${escapeHtml(s.id)}`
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
  // Connection + duplicate check first; confirm only with resolved facts.
  await withProvider(
    ctx,
    "render",
    "services.create",
    async (conn) => {
      const existing = (await rd.listServices(conn.token).catch(() => [])).filter(
        (s) => s.name.toLowerCase() === name.toLowerCase()
      );
      await askConfirmAction(ctx, {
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
    async (conn) => {
      const services = await rd.listServices(conn.token);
      const resolved = resolveService(services, id);
      if (resolved.kind === "many") return ambiguousText(id, resolved.matches);
      const svc = resolved.kind === "one" ? resolved.matches[0] : null;
      const targetId = svc?.id ?? id;
      await askConfirmAction(ctx, {
        kind: "render.restart",
        args: { serviceId: targetId, serviceName: svc?.name ?? id },
        question:
          `Restart Render service <b>${escapeHtml(svc?.name ?? id)}</b> (<code>${escapeHtml(targetId)}</code>)?\n` +
          `It will be briefly unavailable. This restarts the current deploy — it does not deploy new code.`,
        yesLabel: "♻️ Yes, restart it",
      });
    },
    { logActivity: false }
  );
}

export function register(bot: Telegraf) {
  registerConfirmAction("render.createService", async (ctx, args) => {
    const name = String(args.name ?? "");
    const repo = String(args.repo ?? "");
    const branch = String(args.branch ?? "main");
    await withProvider(ctx, "render", "services.create", async (conn) => {
      const s = await rd.createService(conn.token, {
        name,
        repo: `https://github.com/${repo}`,
        branch,
      });
      return (
        `✅ Service <b>${escapeHtml(s.name)}</b> created on the paid starter plan.\n` +
        `id: <code>${escapeHtml(s.id)}</code>${s.url ? `\n${escapeHtml(s.url)}` : ""}\n\n/service ${escapeHtml(s.id)}`
      );
    });
  });
  registerConfirmAction("render.restart", async (ctx, args) => {
    const serviceId = String(args.serviceId ?? "");
    const serviceName = String(args.serviceName ?? serviceId);
    await withProvider(ctx, "render", "services.restart", async (conn) => {
      await rd.restartService(conn.token, serviceId);
      return `♻️ Restarting <b>${escapeHtml(serviceName)}</b> (<code>${escapeHtml(serviceId)}</code>) — give it ~30 seconds.`;
    });
  });

  if (!providerEnabled("render")) {
    const soon = (ctx: Context) => comingSoon(ctx, "Render");
    bot.command("services", soon);
    bot.command("service", soon);
    bot.command(["create-service", "create_service"], soon);
    bot.command("restart", soon);
    bot.command(["service-status", "service_status"], soon);
    return;
  }
  bot.command("services", (ctx) => cmdServices(ctx, argsOf(ctx)));
  bot.command("service", (ctx) => cmdService(ctx, argsOf(ctx)));
  bot.command(["create-service", "create_service"], (ctx) => cmdCreateService(ctx, argsOf(ctx)));
  bot.command("restart", (ctx) => cmdRestart(ctx, argsOf(ctx)));
  bot.command(["service-status", "service_status"], (ctx) => cmdService(ctx, argsOf(ctx)));
}
