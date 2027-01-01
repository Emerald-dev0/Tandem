/**
 * Monitoring commands (Phase 9) — activity, watches, alerts, digests,
 * history, tasks, notifications. Plus Phase 10 niceties: permissions,
 * integration info, reconnect.
 *
 * A notification needs all three: a watch on the repo whose event
 * filter matches, an alert rule that matches, and notifications on.
 * /watch sets up the first two (and turns notifications on, stated in
 * the confirmation) so watching is never silently inert.
 */

import { Telegraf, Context } from "telegraf";
import {
  listActivity,
  addWatch,
  removeWatch,
  listWatches,
  addAlert,
  removeAlert,
  listAlerts,
  getSettings,
  setSettings,
  listTasks,
  getConnection,
  listConnections,
  removeConnection,
  listWatchesForRepo,
} from "../store.js";
import {
  escapeHtml,
  fmtAgo,
  userFromCtx,
  withProvider,
  parseArgs,
  askConfirmAction,
  registerConfirmAction,
  logAccountActivity,
  redactSecrets,
} from "./shared.js";
import { providerDef, PROVIDER_LIST } from "../providers/index.js";
import { config, providerEnabled } from "../config.js";
import { isTaskStuck, reapStuckTasks } from "../workflows.js";
import { ACTIONS, destructiveActions } from "../actions.js";
import * as gh from "../providers/github.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

// ── Watch/alert matching (pure; also used by the GitHub webhook) ────

/** True when a watch's event filter covers this event. Empty = all. */
export function watchMatchesEvent(watchEvents: string[], event: string): boolean {
  return watchEvents.length === 0 || watchEvents.includes("*") || watchEvents.includes(event);
}

/** True when an alert rule covers this event. */
export function alertMatchesEvent(alertEvent: string, event: string): boolean {
  return alertEvent === "*" || alertEvent === event;
}

/**
 * A notification fires only when BOTH the watch filter and an alert
 * rule match the event. (Previously the alert path skipped the watch
 * filter, so watch-push-only + alert-issues still notified on issues.)
 */
export function notificationMatches(opts: {
  watchEvents: string[] | null;
  alertEvents: string[];
  event: string;
}): boolean {
  if (!opts.watchEvents) return false; // alert without watch = no event source
  if (!watchMatchesEvent(opts.watchEvents, opts.event)) return false;
  return opts.alertEvents.some((e) => alertMatchesEvent(e, opts.event));
}

// ── Activity ────────────────────────────────────────────────────────

export interface ActivityArgs {
  limit: number;
  /** Window in hours when a timeframe was given, else null. */
  windowHours: number | null;
}

/** Parse /activity args: [limit] and/or a timeframe like 24h, 7d. Pure. */
export function parseActivityArgs(args: string[]): ActivityArgs {
  let limit = 10;
  let windowHours: number | null = null;
  for (const arg of args) {
    const tf = arg.toLowerCase().match(/^(\d+)(h|d)$/);
    if (tf) {
      windowHours = Number(tf[1]) * (tf[2] === "d" ? 24 : 1);
    } else if (/^\d+$/.test(arg)) {
      limit = Math.min(20, Math.max(1, Number(arg)));
    }
  }
  if (windowHours !== null) limit = 20;
  return { limit, windowHours };
}

export function filterActivityWindow<T extends { createdAt: string }>(
  rows: T[],
  windowHours: number,
  now: number = Date.now()
): T[] {
  const since = now - windowHours * 3600 * 1000;
  return rows.filter((a) => new Date(a.createdAt).getTime() >= since);
}

function windowLabel(hours: number): string {
  return hours % 24 === 0 ? `last ${hours / 24} day(s)` : `last ${hours} hour(s)`;
}

export async function cmdActivity(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const { limit, windowHours } = parseActivityArgs(args);

  if (windowHours !== null) {
    // Fetch far more than we display, then filter — fetching only the
    // display count first undercounts busy windows.
    const fetched = await listActivity(user.telegramUserId, 200);
    const rows = filterActivityWindow(fetched, windowHours);
    const capped = fetched.length >= 200 && rows.length >= 200;
    if (!rows.length) {
      return ctx.reply(`📭 No activity in the ${windowLabel(windowHours)}.`);
    }
    return ctx.reply(
      `📊 <b>Activity</b> — ${windowLabel(windowHours)}: ${capped ? "at least " : ""}${rows.length} event(s)` +
        `${rows.length > limit ? `, showing latest ${limit}` : ""}\n\n${rows
          .slice(0, limit)
          .map((a) => `${a.provider ? providerDef(a.provider)?.icon ?? "🔧" : "🤖"} <b>${escapeHtml(a.action)}</b>${a.detail ? ` — ${escapeHtml(redactSecrets(a.detail).slice(0, 70))}` : ""} <i>${fmtAgo(a.createdAt)}</i>`)
          .join("\n")}`,
      { parse_mode: "HTML" }
    );
  }

  const rows = await listActivity(user.telegramUserId, limit);
  if (!rows.length) {
    return ctx.reply("📭 No activity yet — connect a provider and start working!");
  }
  return ctx.reply(
    `📊 <b>Activity</b> — latest ${rows.length}\n\n${rows
      .map((a) => `${a.provider ? providerDef(a.provider)?.icon ?? "🔧" : "🤖"} <b>${escapeHtml(a.action)}</b>${a.detail ? ` — ${escapeHtml(redactSecrets(a.detail).slice(0, 70))}` : ""} <i>${fmtAgo(a.createdAt)}</i>`)
      .join("\n")}\n\n<i>/activity 24h or /activity 7d for a time window.</i>`,
    { parse_mode: "HTML" }
  );
}

// ── Watch / unwatch / alerts ────────────────────────────────────────

const WATCH_EVENTS = new Set(["push", "pull_request", "issues", "deployment", "workflow_run", "release", "check_run", "*"]);
/** Alerts enabled by default when /watch names no specific events. */
export const DEFAULT_ALERT_EVENTS = ["push", "pull_request", "issues", "workflow_run", "release"];

function validRepo(repo: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.includes("..");
}

export async function cmdWatch(ctx: Context, args: string[]) {
  const [repo, ...events] = args;
  if (!repo) return ctx.reply('Usage: /watch owner/repo [events…]\nExample: /watch me/my-app push pull_request workflow_run');
  if (!validRepo(repo)) return ctx.reply(`"${escapeHtml(repo)}" doesn't look like owner/repo. Usage: /watch owner/repo [events…]`);
  if (!config.githubWebhookSecret)
    return ctx.reply("⚠️ GITHUB_WEBHOOK_SECRET is not set on this deployment, so I can't install a verified webhook. Ask the owner to set it first.");
  const bad = events.filter((e) => !WATCH_EVENTS.has(e));
  if (bad.length) return ctx.reply(`Unknown event(s): ${bad.map(escapeHtml).join(", ")}. Allowed: ${[...WATCH_EVENTS].join(", ")}`);

  const user = await userFromCtx(ctx);
  if (!user) return;
  // Connection check before confirmation.
  const conn = await getConnection(user.telegramUserId, "github");
  if (!conn) return ctx.reply("🐙 GitHub isn't connected yet. Use /connect github first, then /watch again.");
  const settings = await getSettings(user.telegramUserId);
  const alertEvents = events.length && !events.includes("*") ? events : DEFAULT_ALERT_EVENTS;
  const already = (await listWatches(user.telegramUserId)).some((w) => w.repo.toLowerCase() === repo.toLowerCase());

  await askConfirmAction(ctx, {
    kind: "monitoring.watch",
    args: { repo, events },
    provider: "github",
    accountId: conn.accountId,
    accountLabel: conn.label,
    question:
      `${already ? "Update the watch on" : "Watch"} <b>${escapeHtml(repo)}</b> for ${events.length ? escapeHtml(events.join(", ")) : "all events"}?\n` +
      `Tandem will install a repo webhook (needs admin scope), enable default alerts for ${escapeHtml(alertEvents.join(", "))}` +
      `${settings.notificationsEnabled ? "" : ", and turn notifications on (they are currently off)"}. ` +
      `Change alerts any time with /alerts, mute with /notifications off.`,
    yesLabel: "👀 Yes, watch it",
  });
}

registerConfirmAction("monitoring.watch", async (ctx, args) => {
  const repo = String(args.repo ?? "");
  const events = Array.isArray(args.events) ? args.events.filter((e): e is string => typeof e === "string") : [];
  if (!validRepo(repo)) return void (await ctx.reply("That watch confirmation is no longer valid."));
  await withProvider(ctx, "github", "watches.create", async (conn, user) => {
    const hook = await gh.ensureRepoWebhook(
      conn as gh.GithubConn,
      repo,
      `${config.publicBaseUrl}/api/webhooks/github`,
      config.githubWebhookSecret,
      events
    );
    await addWatch(user.telegramUserId, "github", repo, events);
    const alertEvents = events.length && !events.includes("*") ? events : DEFAULT_ALERT_EVENTS;
    for (const event of alertEvents) await addAlert(user.telegramUserId, "*", event);
    const settings = await getSettings(user.telegramUserId);
    if (!settings.notificationsEnabled) {
      await setSettings(user.telegramUserId, { notificationsEnabled: true });
    }
    return (
      `👀 Watching <b>${escapeHtml(repo)}</b> ${hook.created ? "(webhook installed)" : "(webhook already present)"} ` +
      `via GitHub account <b>${escapeHtml(conn.label)}</b>.\n` +
      `🔔 Default alerts enabled for ${escapeHtml(alertEvents.join(", "))} and notifications are on, so matching events will message you.\n` +
      `/alerts to change which events notify you · /notifications off to mute · /unwatch ${escapeHtml(repo)} to stop.`
    );
  });
});

export async function cmdUnwatch(ctx: Context, args: string[]) {
  const [repo] = args;
  const user = await userFromCtx(ctx);
  if (!user) return;
  const watches = await listWatches(user.telegramUserId);
  if (!repo) {
    if (!watches.length) return ctx.reply("You're not watching anything.");
    return ctx.reply(
      `Watching:\n${watches.map((w) => `• ${escapeHtml(w.repo)}${w.events.length ? ` (${escapeHtml(w.events.join(", "))})` : ""}`).join("\n")}\n\n/unwatch owner/repo to stop.`,
      { parse_mode: "HTML" }
    );
  }
  const target = watches.find((w) => w.repo.toLowerCase() === repo.toLowerCase());
  if (!target) return ctx.reply(`You're not watching ${escapeHtml(repo)}. /unwatch with no argument lists your watches.`);
  // Bind to the active GitHub account (webhook removal uses it); with no
  // account connected the local watch can still be removed unbound.
  const conn = await getConnection(user.telegramUserId, "github");
  await askConfirmAction(ctx, {
    kind: "monitoring.unwatch",
    args: { repo: target.repo },
    provider: conn ? "github" : undefined,
    accountId: conn?.accountId,
    accountLabel: conn?.label,
    question:
      `Stop watching <b>${escapeHtml(target.repo)}</b>${target.events.length ? ` (${escapeHtml(target.events.join(", "))})` : ""}? ` +
      `You will stop getting alerts for it, and the repo webhook is removed if nobody else watches it.`,
    yesLabel: "👋 Yes, stop watching",
  });
}

registerConfirmAction("monitoring.unwatch", async (ctx, args, binding) => {
  const repo = String(args.repo ?? "");
  const user = await userFromCtx(ctx);
  if (!user || !validRepo(repo)) return;
  await removeWatch(user.telegramUserId, "github", repo);
  await logAccountActivity(user.telegramUserId, "github", binding?.accountLabel, "watches.remove", repo);
  // Remove the repo webhook too, unless other users still watch this repo.
  let note = "";
  try {
    const others = (await listWatchesForRepo("github", repo)).filter((w) => w.userId !== user.telegramUserId);
    if (!others.length) {
      const conn = await getConnection(user.telegramUserId, "github");
      if (conn) {
        const removed = await gh.deleteRepoWebhook(
          conn as gh.GithubConn,
          repo,
          `${config.publicBaseUrl}/api/webhooks/github`
        );
        note = removed ? " Webhook removed from the repo." : "";
      }
    }
  } catch {
    note = " The repo webhook could not be removed automatically; delete it in GitHub repo settings if you want it gone.";
  }
  await ctx.reply(`👋 Stopped watching ${escapeHtml(repo)}.${note}`);
});

export async function cmdAlerts(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const [sub, event] = args;
  if (sub === "add" && event) {
    if (!WATCH_EVENTS.has(event)) return ctx.reply(`Unknown event. Allowed: ${[...WATCH_EVENTS].join(", ")}`);
    await addAlert(user.telegramUserId, "*", event);
    const watches = await listWatches(user.telegramUserId);
    const settings = await getSettings(user.telegramUserId);
    const warnings = [
      watches.length === 0 ? "⚠️ You have no watches yet, so this cannot fire — /watch owner/repo first." : "",
      !settings.notificationsEnabled ? "⚠️ Notifications are off, so alerts stay silent — /notifications on to hear them." : "",
    ].filter(Boolean);
    return ctx.reply(
      `🔔 Alert added for <code>${escapeHtml(event)}</code> events.${warnings.length ? `\n${warnings.join("\n")}` : ""}`,
      { parse_mode: "HTML" }
    );
  }
  if (sub === "remove" && event) {
    const alerts = await listAlerts(user.telegramUserId);
    if (!alerts.some((a) => a.event === event)) {
      return ctx.reply(`No alert rule for ${escapeHtml(event)}. /alerts lists your rules.`);
    }
    await askConfirmAction(ctx, {
      kind: "monitoring.alert.remove",
      args: { event },
      question: `Remove the alert rule for <code>${escapeHtml(event)}</code> events? Watches keep logging activity, but ${escapeHtml(event)} events will no longer notify you.`,
      yesLabel: "🔕 Yes, remove it",
    });
    return;
  }
  const [alerts, watches, settings] = await Promise.all([
    listAlerts(user.telegramUserId),
    listWatches(user.telegramUserId),
    getSettings(user.telegramUserId),
  ]);
  return ctx.reply(
    `🔔 <b>Alert rules</b>\n\n${alerts.map((a) => `• ${escapeHtml(a.event)} (${escapeHtml(a.provider)})`).join("\n") || "none yet"}\n\n` +
      `Alerts only fire for repos you watch (${watches.length ? `watching ${watches.map((w) => escapeHtml(w.repo)).join(", ")}` : "no watches yet — /watch owner/repo"}), ` +
      `only when the watch's event filter also matches, and only while notifications are on (currently <b>${settings.notificationsEnabled ? "on" : "off"}</b>).\n\n` +
      `Add: /alerts add <event> · Remove: /alerts remove <event>\nEvents: push, pull_request, issues, deployment, workflow_run, release, check_run, or * for everything.`,
    { parse_mode: "HTML" }
  );
}

registerConfirmAction("monitoring.alert.remove", async (ctx, args) => {
  const event = String(args.event ?? "");
  const user = await userFromCtx(ctx);
  if (!user || !WATCH_EVENTS.has(event)) return;
  await removeAlert(user.telegramUserId, "*", event);
  await ctx.reply(`🔕 Removed alert for ${escapeHtml(event)}.`);
});

// ── Digest / notifications ──────────────────────────────────────────

export async function cmdDigest(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const [toggle] = args;
  if (toggle === "on" || toggle === "off") {
    await setSettings(user.telegramUserId, { digestEnabled: toggle === "on" });
    await logAccountActivity(user.telegramUserId, null, undefined, "digest.toggle", toggle).catch(() => {});
    const settings = await getSettings(user.telegramUserId);
    return ctx.reply(
      `☀️ Daily digest ${toggle === "on" ? "enabled" : "disabled"} (sent ~08:00 UTC).` +
        (toggle === "on" && !settings.notificationsEnabled
          ? `\n⚠️ Notifications are off, and the digest respects that — /notifications on or it will not send.`
          : "")
    );
  }
  const settings = await getSettings(user.telegramUserId);
  return ctx.reply(
    `☀️ Daily digest is <b>${settings.digestEnabled ? "on" : "off"}</b> and notifications are <b>${settings.notificationsEnabled ? "on" : "off"}</b> ` +
      `(the digest only sends when both are on).\n/digest on|off to change.`,
    { parse_mode: "HTML" }
  );
}

export async function cmdNotifications(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const [toggle] = args;
  if (toggle === "on" || toggle === "off") {
    await setSettings(user.telegramUserId, { notificationsEnabled: toggle === "on" });
    await logAccountActivity(user.telegramUserId, null, undefined, "notifications.toggle", toggle).catch(() => {});
    return ctx.reply(
      `🔔 Notifications ${toggle === "on" ? "enabled — watch alerts and the daily digest can message you." : "muted — watch alerts and the daily digest will stay silent."}`
    );
  }
  const settings = await getSettings(user.telegramUserId);
  return ctx.reply(
    `🔔 Notifications are <b>${settings.notificationsEnabled ? "on" : "off"}</b> (covers watch alerts and the daily digest).\n/notifications on|off`,
    { parse_mode: "HTML" }
  );
}

// ── History / tasks ─────────────────────────────────────────────────

function taskIcon(t: { status: string; updatedAt: string }): string {
  if (t.status === "done") return "✅";
  if (t.status === "failed") return "❌";
  if (t.status === "partial") return "⚠️";
  return isTaskStuck(t as Parameters<typeof isTaskStuck>[0]) ? "⚠️" : "🔄";
}

export async function cmdHistory(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  // listTasks sorts by creation time; sort again defensively and reap
  // stuck tasks so they stop rendering as in-progress.
  const tasks = await reapStuckTasks(
    user.telegramUserId,
    (await listTasks(user.telegramUserId, 10)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  );
  const activity = await listActivity(user.telegramUserId, 5);
  const taskLines = tasks.length
    ? tasks
        .map((t) => `${taskIcon(t)} ${escapeHtml(t.workflow)}${t.status === "failed" && t.steps.some((s) => s.detail?.includes("stuck")) ? " (stuck, marked failed)" : ""} ${t.args.length ? `<code>${escapeHtml(t.args.join(" "))}</code>` : ""} <i>${fmtAgo(t.updatedAt)}</i>`)
        .join("\n")
    : "no workflow runs yet";
  const actLines = activity.length
    ? activity.map((a) => `• ${escapeHtml(a.action)} <i>${fmtAgo(a.createdAt)}</i>`).join("\n")
    : "no activity yet";
  return ctx.reply(`📜 <b>History</b>\n\n<b>Workflows</b> (newest first)\n${taskLines}\n\n<b>Recent activity</b>\n${actLines}`, {
    parse_mode: "HTML",
  });
}

export async function cmdTasks(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const tasks = await reapStuckTasks(
    user.telegramUserId,
    (await listTasks(user.telegramUserId, 10)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  );
  if (!tasks.length) return ctx.reply("🈳 No workflow tasks yet. Try /run diagnose.");
  return ctx.reply(
    `🗂 <b>Workflow tasks</b> (newest first)\n\n${tasks
      .map((t) => {
        const done = t.steps.filter((s) => s.status === "done").length;
        const stuckNote = t.steps.some((s) => s.detail?.includes("stuck")) ? " — stuck, marked failed" : "";
        return `${taskIcon(t)} <b>${escapeHtml(t.workflow)}</b> — ${done}/${t.steps.length} steps${stuckNote} <i>${fmtAgo(t.updatedAt)}</i>`;
      })
      .join("\n")}\n\n/run <workflow> to start one.`,
    { parse_mode: "HTML" }
  );
}

// ── Permissions / integration / reconnect ───────────────────────────

export async function cmdPermissions(ctx: Context) {
  return ctx.reply(
    `🔐 <b>Permissions Tandem holds</b>\n\nThese are broad for some providers; review them honestly:\n\n` +
      PROVIDER_LIST.map(
        (p) =>
          `${p.icon} <b>${p.displayName}</b>${providerEnabled(p.name) ? "" : " (switched off here)"} — ${escapeHtml(p.scopesHint)}`
      ).join("\n") +
      `\n\n${ACTIONS.length} actions in the registry, ${destructiveActions().length} of them destructive and always confirmed first.` +
      `\nEach connected account has its own encrypted token; commands use the active account per provider, ` +
      `and confirmations name the account they will run against. Tokens are never shown back to you.\n/connections to see what's linked.`,
    { parse_mode: "HTML" }
  );
}

export async function cmdIntegration(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const [provider] = args;
  if (!provider) {
    return ctx.reply(
      `🔌 <b>Integrations</b>\n\n` +
        PROVIDER_LIST.map(
          (p) =>
            `${p.icon} ${p.displayName} — ${providerEnabled(p.name) ? (p.connectKind === "oauth" ? "login flow" : "API key") : "switched off here"}`
        ).join("\n") +
        `\n\n/integration <name> for details.`,
      { parse_mode: "HTML" }
    );
  }
  const def = providerDef(provider);
  if (!def) return ctx.reply(`Unknown provider "${escapeHtml(provider)}".`);
  const accounts = await listConnections(user.telegramUserId, provider);
  const accountLines = accounts.length
    ? accounts
        .map(
          (a) =>
            `${a.active ? "🟢" : "⚪"} <b>${escapeHtml(a.label)}</b>${a.active ? " (active)" : ""} via ${escapeHtml(a.authType)}` +
            `${a.teamSlug ? ` · team ${escapeHtml(a.teamSlug)}` : ""} · since ${escapeHtml(a.connectedAt.slice(0, 10))}`
        )
        .join("\n")
    : "⚪ not connected";
  return ctx.reply(
    `${def.icon} <b>${def.displayName}</b>${providerEnabled(provider) ? "" : " (switched off on this deployment)"}\n\n` +
      `Accounts (${accounts.length}):\n${accountLines}\n\n` +
      `Needs: ${escapeHtml(def.scopesHint)}\n\n` +
      `${accounts.length ? `Commands use the active account. /disconnect ${escapeHtml(provider)} removes one account; other accounts stay connected.` : providerEnabled(provider) ? `/connect ${escapeHtml(provider)} to add an account.` : "Not enabled here — the owner can switch it on (see SETUP.md)."}`,
    { parse_mode: "HTML" }
  );
}

export async function cmdReconnect(ctx: Context, args: string[]) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const [provider] = args;
  if (!provider || !providerDef(provider)) return ctx.reply("Usage: /reconnect <github|vercel|cloudflare|render>");
  const existing = await getConnection(user.telegramUserId, provider);
  if (!existing) return ctx.reply(`${escapeHtml(provider)} is not connected. Use /connect ${escapeHtml(provider)}.`);
  const others = (await listConnections(user.telegramUserId, provider)).length - 1;
  await askConfirmAction(ctx, {
    kind: "monitoring.reconnect",
    args: { provider, accountId: existing.accountId, accountLabel: existing.label },
    provider,
    accountId: existing.accountId,
    accountLabel: existing.label,
    question:
      `Disconnect the active <b>${escapeHtml(provider)}</b> account <b>${escapeHtml(existing.label)}</b> so you can reconnect it? ` +
      `Only this account's stored credential is deleted${others > 0 ? `; your other ${others} ${escapeHtml(provider)} account(s) stay connected` : ""}.`,
    yesLabel: "🔄 Yes, clear it",
  });
}

registerConfirmAction("monitoring.reconnect", async (ctx, args, binding) => {
  const provider = String(args.provider ?? "");
  const user = await userFromCtx(ctx);
  if (!user || !providerDef(provider)) return;
  // Remove exactly the confirmed account, never whichever is active now
  // (runConfirmAction already refused if the active account changed).
  const accountId = typeof args.accountId === "string" ? args.accountId : binding?.accountId;
  const removed = await removeConnection(user.telegramUserId, provider, accountId);
  await logAccountActivity(
    user.telegramUserId,
    provider,
    removed?.label ?? binding?.accountLabel,
    "disconnected",
    "reconnect requested"
  );
  await ctx.reply(
    `🔄 ${escapeHtml(provider)} account <b>${escapeHtml(removed?.label ?? binding?.accountLabel ?? "")}</b> cleared.\n/connect ${escapeHtml(provider)} to link it again.`,
    { parse_mode: "HTML" }
  );
});

export function register(bot: Telegraf) {
  bot.command("activity", (ctx) => cmdActivity(ctx, argsOf(ctx)));
  bot.command("watch", (ctx) => cmdWatch(ctx, argsOf(ctx)));
  bot.command("unwatch", (ctx) => cmdUnwatch(ctx, argsOf(ctx)));
  bot.command("alerts", (ctx) => cmdAlerts(ctx, argsOf(ctx)));
  bot.command("digest", (ctx) => cmdDigest(ctx, argsOf(ctx)));
  bot.command("history", (ctx) => cmdHistory(ctx, argsOf(ctx)));
  bot.command("tasks", (ctx) => cmdTasks(ctx, argsOf(ctx)));
  bot.command("notifications", (ctx) => cmdNotifications(ctx, argsOf(ctx)));
  bot.command("permissions", (ctx) => cmdPermissions(ctx));
  bot.command("integration", (ctx) => cmdIntegration(ctx, argsOf(ctx)));
  bot.command("reconnect", (ctx) => cmdReconnect(ctx, argsOf(ctx)));
}
