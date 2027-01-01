/**
 * Tandem bot — core handlers + wiring for the command modules.
 *
 * Phases: 1 (Telegram foundation) · 2 (integration framework, vault,
 * OAuth connect flows) · 3–6 (provider commands) · 7 (NL understanding) ·
 * 8 (workflows) · 9 (monitoring) · 10 (hardening: rate limits, owner
 * guard, confirmations, secret hygiene).
 */

import { Telegraf, Context, Markup } from "telegraf";
import { config, oauthEnabled, providerEnabled } from "./config.js";
import {
  getOrCreateUser,
  userCount,
  saveConnection,
  listConnections,
  removeConnection,
  getConnection,
  getPending,
  setPending,
  clearPending,
  saveOAuthState,
  logActivity,
} from "./store.js";
import {
  mainMenuKeyboard,
  homeKeyboard,
  connectKeyboard,
  githubKeyboard,
  vercelKeyboard,
  shipKeyboard,
  settingsKeyboard,
  cancelFlowKeyboard,
  disconnectKeyboard,
  connectDoneKeyboard,
  genKeyKeyboard,
} from "./keyboards.js";
import { VERSION } from "./version.js";
import { PROVIDER_LIST, providerDef, validateToken, ProviderError } from "./providers/index.js";
import * as cfOps from "./providers/cloudflare.js";
import { vaultReady, generateKey, randomHex } from "./vault.js";
import { storageMode } from "./storage.js";
import { connectOptions, storageProvider, type OAuthProvider } from "./oauth.js";
import { parse as nlpParse } from "./nlp.js";
import { checkLimit, LIMITS } from "./ratelimit.js";
import { escapeHtml, looksSecret, runConfirm, runConfirmAction, registerConfirmAction, askConfirmAction, parseArgs, userFromCtx, comingSoon, withProvider } from "./commands/shared.js";

// Command modules (Phases 3–9)
import { register as registerGithub, cmdRepos, cmdCreateRepo, cmdSearch, cmdStar, cmdUnstar, cmdFork, cmdCommits, cmdCommitInfo, cmdPr, cmdIssue, cmdRepoEdit, cmdRepoDelete } from "./commands/github.js";
import { register as registerVercel, cmdDeploy, cmdDeployments, cmdProjects, cmdPromote, cmdDeploymentCancel, cmdProjectDelete } from "./commands/vercel.js";
import { register as registerCloudflare, cmdZones, cmdDns, cmdDnsAdd, cmdPurge } from "./commands/cloudflare.js";
import { register as registerRender, cmdServices, cmdRestart } from "./commands/render.js";
import {
  register as registerMonitoring,
  cmdActivity,
} from "./commands/monitoring.js";
import { register as registerWorkflows, cmdRun, cmdWorkflows } from "./commands/workflows.js";

export function botCommands() {
  const base = [
    { command: "start", description: "Home screen" },
    { command: "help", description: "Help by section" },
    { command: "connect", description: "Connect GitHub, Vercel and more" },
    { command: "connections", description: "Connected providers" },
    { command: "disconnect", description: "Disconnect a provider" },
    { command: "repos", description: "List GitHub repositories" },
    { command: "create_repo", description: "Create a repository" },
    { command: "deploy", description: "Deploy a Vercel project" },
    { command: "deployments", description: "List deployments" },
    { command: "projects", description: "List Vercel projects" },
    { command: "workflows", description: "Multi-step workflows" },
    { command: "run", description: "Run a workflow" },
    { command: "activity", description: "Recent activity" },
    { command: "watch", description: "Watch a repo for events" },
    { command: "alerts", description: "Alert rules for watched repos" },
    { command: "status", description: "Connection status" },
    { command: "diagnose", description: "Health check" },
    { command: "profile", description: "Your profile" },
    { command: "settings", description: "Settings" },
    { command: "cancel", description: "Cancel the current flow" },
  ];
  // Held-back providers get no menu entries until they are enabled.
  if (providerEnabled("cloudflare")) {
    base.push({ command: "zones", description: "List Cloudflare zones" });
    base.push({ command: "dns", description: "List DNS records" });
  }
  if (providerEnabled("render")) {
    base.push({ command: "services", description: "List Render services" });
  }
  return base;
}

export const BOT_COMMANDS = botCommands();

export async function registerCommands(bot: Telegraf) {
  // Telegram only accepts [a-z0-9_] in command names — normalize hyphens.
  const sanitized = botCommands().map((c) => ({
    ...c,
    command: c.command.replace(/-/g, "_"),
  }));
  await bot.telegram.setMyCommands(sanitized);
}

const MENU_LABELS = new Set(["🐙 GitHub", "▲ Vercel", "🚀 Ship", "📊 Activity", "🔌 Connections", "⚙️ Settings", "🚀 Create", "☁️ Deployments", "🌐 Infrastructure"]);

// (comingSoon lives in commands/shared.ts — Cloudflare/Render launch holdback.)

export function isOwnerCtx(ctx: Context): boolean {
  return (
    (config.ownerId > 0 && ctx.from?.id === config.ownerId) ||
    (config.ownerUsername !== "" &&
      (ctx.from?.username ?? "").toLowerCase() === config.ownerUsername.toLowerCase())
  );
}

/** The one home screen: state-aware, edited in place from callbacks. */
export async function showHome(ctx: Context, edit = false) {
  const user = await userFromCtx(ctx);
  const conns = user ? await listConnections(user.telegramUserId) : [];
  const connected = conns.map((c) => c.provider);
  const status = PROVIDER_LIST.filter((p) => providerEnabled(p.name))
    .map((p) => {
      const c = conns.find((x) => x.provider === p.name);
      return c ? `${p.icon} ${p.displayName} connected${c.identity ? ` as ${escapeHtml(c.identity)}` : ""}` : `${p.icon} ${p.displayName} not connected`;
    })
    .join(" · ");
  const held = PROVIDER_LIST.filter((p) => !providerEnabled(p.name)).map((p) => p.displayName);
  const next = !connected.includes("github")
    ? "Connect GitHub first, then Vercel to deploy."
    : !connected.includes("vercel")
      ? "GitHub is in. Connect Vercel when you want to deploy."
      : "Try: \"list my repos\" or \"deploy my-app\".";
  const text =
    `🏠 <b>Tandem home</b>\n\n${status}\n` +
    (held.length ? `<i>${held.join(" and ")} coming soon.</i>\n` : "") +
    `\n${next}`;
  const extra = { parse_mode: "HTML" as const, reply_markup: homeKeyboard(connected).reply_markup };
  if (edit && ctx.callbackQuery?.message) {
    try {
      return await ctx.editMessageText(text, extra);
    } catch { /* message too old or unchanged; fall through to a fresh one */ }
  }
  return ctx.reply(text, extra);
}

// ── Connect flows ───────────────────────────────────────────────────

async function startConnect(ctx: Context, providerRaw: string) {
  const provider = storageProvider(providerRaw as OAuthProvider);
  if (!providerEnabled(provider)) {
    return comingSoon(ctx, provider === "cloudflare" ? "Cloudflare" : "Render");
  }
  const def = providerDef(provider);
  if (!def) {
    return ctx.reply(
      `Unknown provider "${escapeHtml(providerRaw)}". Try /connect github or /connect vercel.`,
      { parse_mode: "HTML" }
    );
  }
  const user = await userFromCtx(ctx);
  if (!user) return ctx.reply("I couldn't identify your Telegram account.");

  const existing = await getConnection(user.telegramUserId, provider);
  if (existing && !(ctx as unknown as { _replace?: boolean })._replace) {
    return ctx.reply(
      `${def.icon} <b>${def.displayName}</b> is already connected${existing.identity ? ` as ${escapeHtml(existing.identity)}` : ""} (via ${escapeHtml(existing.authType)}).`,
      {
        parse_mode: "HTML",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback("🔁 Replace connection", `replace:${provider}`)],
          [Markup.button.callback("⬅️ Home", "nav:home")],
        ]).reply_markup,
      }
    );
  }

  if (!vaultReady()) {
    if (!isOwnerCtx(ctx)) {
      return ctx.reply(
        "🔐 This instance is not ready to store credentials yet. The owner needs to finish setup first.",
        { parse_mode: "HTML" }
      );
    }
    return ctx.reply(
      `🔐 <b>Encryption key required first</b>\n\n` +
        `Before I store any provider credential, Tandem needs an <b>ENCRYPTION_KEY</b> ` +
        `to lock it in the vault (AES-256-GCM).\n\n` +
        `Tap below and I'll generate one — you save it in Vercel and come back.`,
      { parse_mode: "HTML", reply_markup: genKeyKeyboard().reply_markup }
    );
  }

  // Preferred: OAuth / GitHub App login buttons.
  const buttons: any[] = [];
  const options = connectOptions();
  for (const opt of options) {
    if (storageProvider(opt.provider) !== provider) continue;
    const nonce = randomHex(16);
    await saveOAuthState(nonce, user.telegramUserId, opt.provider);
    const url = `${config.publicBaseUrl}/api/oauth/start?provider=${opt.provider}&state=${nonce}`;
    buttons.push([Markup.button.url(opt.label, url)]);
  }

  // Fallback: paste a token/key directly. Pending state is set ONLY when
  // the user taps paste, so ordinary messages are never eaten as tokens.
  buttons.push([Markup.button.callback("🔑 I'll paste a token instead", `paste:${provider}`)]);
  buttons.push([Markup.button.callback("🚫 Cancel", "flow:cancel")]);

  const mine = options.filter((o) => storageProvider(o.provider) === provider);
  const how =
    mine.length > 0
      ? `Tap <b>Log in</b> and Tandem gets access the official way — nothing to copy.`
      : `${escapeHtml(def.tokenHelp)}\n\nThen tap paste below and send it here.`;

  return ctx.reply(
    `${def.icon} <b>Connect ${def.displayName}</b>\n\n${how}\n\n` +
      `🔒 Either way, the credential is encrypted immediately (AES-256-GCM), ` +
      `never shown back, and I'll try to delete your token message.\n\n` +
      `Send /cancel to abort.`,
    { parse_mode: "HTML", reply_markup: Markup.inlineKeyboard(buttons).reply_markup }
  );
}

// ── Help text ───────────────────────────────────────────────────────

export function helpText(): string {
  const cf = providerEnabled("cloudflare");
  const render = providerEnabled("render");
  return `
<b>Tandem help</b>

<b>Connect</b>
/connect — log in or paste a token
/connections · /disconnect · /reconnect · /permissions

<b>GitHub</b>
/repos [page] · /create_repo &lt;name&gt; [private|public]
/repo owner/name · /file owner/name path · /commit owner/name path "msg" "content"
/branches owner/name · /commits owner/name · /search query
/pr list owner/name · /issue list owner/name · /runs owner/name
/star owner/name · /fork owner/name · /repo_delete owner/name

<b>Vercel</b>
/projects · /project name · /deploy project · /deployments [project]
/env project · /domains project · /logs deployment_id · /promote deployment_id
${cf ? `
<b>Cloudflare</b>
/zones · /dns zone · /dns_add zone TYPE name "content" · /purge zone
` : ""}${render ? `
<b>Render</b>
/services · /service id · /restart id
` : ""}
<b>Workflows and monitoring</b>
/workflows · /run ship_it name · /diagnose · /activity
/watch owner/name · /alerts · /notifications · /digest · /tasks

<b>Account</b>
/start · /profile · /status · /settings · /cancel

Or type it plainly: "create a private repo called calder-api",
"deploy my-app", "list my repos", "star owner/repo".
${!cf || !render ? `<i>Coming soon: ${[!cf && "Cloudflare", !render && "Render"].filter(Boolean).join(" and ")}.</i>\n` : ""}
<i>Tandem v${VERSION}</i>
`.trim();
}

// ── Bot factory ─────────────────────────────────────────────────────

export function createBot() {
  const bot = new Telegraf(config.botToken);

  // Persisted confirmation: env value arrives via pending intake, is stored
  // encrypted inside the confirmation descriptor, never in plain text.
  registerConfirmAction("nlp.dispatch", async (ctx, args) => {
    const command = String(args.command ?? "");
    const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    const table: Record<string, (c: Context, a: string[]) => Promise<unknown>> = {
      star: cmdStar,
      unstar: cmdUnstar,
      fork: cmdFork,
      pr: cmdPr,
      issue: cmdIssue,
    };
    const fn = table[command];
    if (fn) await fn(ctx, cmdArgs);
    else await ctx.reply("That action is no longer available. Run the command again.");
  });

  registerConfirmAction("env.set", async (ctx, args) => {
    const project = String(args.project ?? "");
    const key = String(args.key ?? "");
    const value = String(args.value ?? "");
    await withProvider(ctx, "vercel", "env.set", async (conn) => {
      const vc = await import("./providers/vercel.js");
      const scope = vc.vercelScopeFromIdentity(conn.identity);
      const vars = await vc.listEnv(conn.token, project, scope);
      const matches = vars.filter((v: { key: string; id: string }) => v.key === key);
      if (matches.length > 1) {
        return `⚠️ <code>${escapeHtml(key)}</code> exists in ${matches.length} targets on ${escapeHtml(project)}. Remove the duplicates in Vercel first so I do not update the wrong one.`;
      }
      if (matches.length === 1) await vc.updateEnv(conn.token, project, matches[0].id, value, scope);
      else await vc.setEnv(conn.token, project, key, value, ["production"], scope);
      return `✅ Env <code>${escapeHtml(key)}</code> ${matches.length ? "updated" : "set"} on ${escapeHtml(project)} (production).`;
    });
  });

  // Access control + rate limit for every update. Private chats only:
  // tokens, confirmations and provider data must never land in a group.
  bot.use(async (ctx, next) => {
    const chatType = ctx.chat?.type;
    if (chatType && chatType !== "private") {
      if (ctx.callbackQuery) await ctx.answerCbQuery("Tandem works in private chat only.").catch(() => {});
      return; // silently drop group/channel updates
    }
    if (!ctx.from) return;
    const isOwner =
      (config.ownerId > 0 && ctx.from.id === config.ownerId) ||
      (config.ownerUsername !== "" &&
        (ctx.from.username ?? "").toLowerCase() === config.ownerUsername.toLowerCase());
    const restricted = Boolean(config.ownerId || config.ownerUsername || config.allowedUserIds.length);
    if (restricted) {
      const allowed = isOwner || config.allowedUserIds.includes(ctx.from.id);
      if (!allowed) {
        // One quiet refusal; rate limiter below never sees strangers.
        return ctx.reply("🔒 This Tandem instance is private. Ask the owner for access.");
      }
    } else if (config.isProduction && !config.allowPublic) {
      return ctx.reply(
        "🔒 This Tandem instance is not configured for public use yet. The owner must set OWNER_TELEGRAM_ID, TELEGRAM_ALLOWED_USER_IDS, or ALLOW_PUBLIC=true."
      );
    }
    const limit = checkLimit(ctx.from.id, "messages", LIMITS.messages);
    if (!limit.ok) {
      return ctx.reply(`⏳ Slow down a little — try again in ${limit.retryAfterSec}s.`);
    }
    if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {});
    // A command or menu tap cancels any pending input flow, with a note,
    // so a forgotten flow can never eat the next innocent message.
    const msgText = ctx.message && "text" in ctx.message ? ctx.message.text : "";
    const cbData = ctx.callbackQuery && "data" in ctx.callbackQuery ? String(ctx.callbackQuery.data) : "";
    const isFlowTap = /^(nav:|welcome:|settings:|github:|deploy:|vercel:|ship:|soon:)/.test(cbData);
    if ((msgText.startsWith("/") && !msgText.startsWith("/cancel")) || MENU_LABELS.has(msgText) || isFlowTap) {
      const pending = await getPending(ctx.from.id).catch(() => undefined);
      if (pending) {
        await clearPending(ctx.from.id).catch(() => {});
        await ctx.reply("↩️ Cancelled the pending step. Nothing was saved.").catch(() => {});
      }
    }
    return next();
  });

  // ── /start ────────────────────────────────────────────────────────
  bot.start(async (ctx) => {
    const user = await userFromCtx(ctx);
    const isNew = Boolean(user && user.createdAt.getTime() > Date.now() - 5000);
    const payload = ctx.startPayload ?? "";

    if (payload.startsWith("connected_")) {
      const provider = payload.slice("connected_".length);
      const def = providerDef(provider);
      const conns = user ? await listConnections(user.telegramUserId) : [];
      const conn = conns.find((c) => c.provider === provider);
      if (!def) return showHome(ctx);
      return ctx.reply(
        `${def.icon} <b>${def.displayName} connected!</b>${conn?.identity ? `\nAccount: ${escapeHtml(conn.identity)}` : ""}\n\nWhat next?`,
        { parse_mode: "HTML", reply_markup: connectDoneKeyboard(provider).reply_markup }
      );
    }
    if (payload.startsWith("oauth_fail_")) {
      const provider = payload.slice("oauth_fail_".length);
      const def = providerDef(provider);
      return ctx.reply(
        `😕 ${def ? escapeHtml(def.displayName) : "That"} connection did not finish. Nothing was saved.`,
        {
          parse_mode: "HTML",
          reply_markup: Markup.inlineKeyboard([
            [Markup.button.callback("🔌 Try connecting again", def ? `connect:${provider}` : "welcome:connect")],
            [Markup.button.callback("🏠 Home", "nav:home")],
          ]).reply_markup,
        }
      );
    }

    if (isNew) {
      await ctx.reply("👋 Welcome to <b>Tandem</b>. The menu below stays handy.", {
        parse_mode: "HTML",
        reply_markup: mainMenuKeyboard.reply_markup,
      });
    }
    return showHome(ctx);
  });

  bot.command("help", (ctx) => ctx.reply(helpText(), { parse_mode: "HTML" }));
  bot.command("commands", (ctx) => ctx.reply(helpText(), { parse_mode: "HTML" }));

  // ── Account commands ──────────────────────────────────────────────
  bot.command("profile", async (ctx) => {
    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");
    return ctx.reply(
      `<b>👤 Your Tandem profile</b>\n\n` +
        `Name: ${escapeHtml(user.firstName ?? "—")}\n` +
        `Telegram: @${escapeHtml(user.telegramUsername ?? "—")}\n` +
        `Telegram ID: <code>${user.telegramUserId}</code>\n` +
        `Workspace: <code>${user.workspaceId}</code>\n` +
        `Member since: ${user.createdAt.toLocaleDateString()}\n` +
        `Connected services: ${user.connectedProviders.length ? user.connectedProviders.join(", ") : "none yet"}`,
      { parse_mode: "HTML" }
    );
  });

  const sendStatus = async (ctx: Context) => {
    const user = await userFromCtx(ctx);
    const lines = PROVIDER_LIST.map((p) => {
      const connected = user?.connectedProviders.includes(p.name);
      return `${connected ? "🟢" : "⚪"} ${p.displayName} — ${connected ? "connected" : "not connected"}`;
    });
    const storage =
      storageMode() === "postgres"
        ? "🟢 Postgres (persistent)"
        : storageMode() === "redis"
          ? "🟡 Redis (persistent)"
          : "🟡 in-memory (connect Neon Postgres in Vercel → Storage)";
    const vault = vaultReady() ? "🟢 ready" : "🟡 no ENCRYPTION_KEY yet";
    const isOwner =
      (config.ownerId > 0 && ctx.from?.id === config.ownerId) ||
      (config.ownerUsername !== "" &&
        (ctx.from?.username ?? "").toLowerCase() === config.ownerUsername.toLowerCase());
    const instanceLines = isOwner ? `Users: ${await userCount()}\nStorage: ${storage}\nVault: ${vault}\n` : "";
    return ctx.reply(
      `<b>📊 Tandem status</b> v${VERSION}\n\nBot: 🟢 online\n${instanceLines}\n${lines.join("\n")}\n\n/diagnose for a full health check.`,
      { parse_mode: "HTML" }
    );
  };
  bot.command("status", sendStatus);

  bot.command("login", (ctx) =>
    ctx.reply(
      "🔐 <b>Login</b>\n\n" +
        "Tandem accounts are created automatically when you send /start — there's nothing extra to do.\n\n" +
        "To give Tandem access to your tools, use /connect — you'll get a proper " +
        "\"Log in with…\" flow where you authorize on the provider's own site.",
      { parse_mode: "HTML" }
    )
  );

  bot.command("logout", async (ctx) => {
    const user = await userFromCtx(ctx);
    if (user) await clearPending(user.telegramUserId);
    return ctx.reply(
      "👋 Pending flows cleared. Your provider connections stay linked (use /disconnect to remove them). Send /start anytime."
    );
  });

  bot.command("settings", (ctx) =>
    ctx.reply("⚙️ <b>Settings</b>", { parse_mode: "HTML", reply_markup: settingsKeyboard.reply_markup })
  );

  bot.command("workspace", async (ctx) => {
    const user = await userFromCtx(ctx);
    return ctx.reply(
      `🏠 <b>Workspace</b>\n\nYou're in <code>${user?.workspaceId ?? "—"}</code>.\n\n` +
        "One workspace per account today. Team workspaces are not available yet.",
      { parse_mode: "HTML" }
    );
  });

  bot.command("cancel", async (ctx) => {
    const user = await userFromCtx(ctx);
    const pending = user ? await getPending(user.telegramUserId) : undefined;
    if (user) await clearPending(user.telegramUserId);
    return ctx.reply(
      pending ? "✅ Cancelled. Nothing is pending now." : "No active operation to cancel right now. ✅"
    );
  });

  // ── Integration commands (Phase 2) ────────────────────────────────
  bot.command("connect", async (ctx) => {
    const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
    const arg = text.split(/\s+/)[1]?.toLowerCase();
    if (arg) {
      if (providerDef(arg) || arg === "github_app") return startConnect(ctx, arg);
      return ctx.reply(`Unknown provider "${escapeHtml(arg)}". Try /connect github or /connect vercel.`, {
        parse_mode: "HTML",
      });
    }

    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");

    // Credentials get vaulted, so the key comes first.
    if (!vaultReady()) {
      return ctx.reply(
        `🔐 <b>Encryption key required first</b>\n\n` +
          `Before I store any provider credential, Tandem needs an <b>ENCRYPTION_KEY</b> ` +
          `to lock it in the vault (AES-256-GCM).\n\n` +
          (isOwnerCtx(ctx)
          ? `Tap below and I'll generate one — save it in Vercel (Settings → Environment Variables), Redeploy, then send /connect again.`
          : `The instance owner needs to finish setup before credentials can be stored.`),
        isOwnerCtx(ctx)
          ? { parse_mode: "HTML", reply_markup: genKeyKeyboard().reply_markup }
          : { parse_mode: "HTML" }
      );
    }

    const options = connectOptions();
    const buttons: any[] = [];
    for (const opt of options) {
      if (!providerEnabled(storageProvider(opt.provider))) continue; // held back
      const nonce = randomHex(16);
      await saveOAuthState(nonce, user.telegramUserId, opt.provider);
      buttons.push([
        Markup.button.url(opt.label, `${config.publicBaseUrl}/api/oauth/start?provider=${opt.provider}&state=${nonce}`),
      ]);
    }
    for (const p of PROVIDER_LIST) {
      if (!providerEnabled(p.name)) continue; // held back: no dead buttons
      buttons.push([Markup.button.callback(`${p.icon} ${p.displayName} — log in or paste token`, `connect:${p.name}`)]);
    }
    const held = PROVIDER_LIST.filter((p) => !providerEnabled(p.name));
    if (held.length) {
      buttons.push([
        Markup.button.callback(`⏳ ${held.map((p) => p.displayName).join(" & ")} — coming soon`, "soon:more"),
      ]);
    }
    buttons.push([Markup.button.callback("⬅️ Home", "nav:home")]);

    const intro =
      options.length > 0
        ? `Pick a provider. The <b>Log in</b> buttons are the easy way — Tandem gets installed on your account with proper permissions.`
        : `One-tap <b>Log in</b> buttons appear here once the OAuth apps are configured (SETUP.md step 7).\n\n` +
          `For now, pick a provider below and <b>paste its token</b> — I'll verify it and store it encrypted.`;

    return ctx.reply(`🔌 <b>Connect a service</b>\n\n${intro}`, {
      parse_mode: "HTML",
      reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
    });
  });

  bot.command("connections", async (ctx) => {
    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");
    const list = await listConnections(user.telegramUserId);
    if (!list.length) {
      return ctx.reply(
        "🔌 No services connected yet.\n\nUse /connect to add GitHub, Vercel, Cloudflare or Render."
      );
    }
    const how = (t: string) => (t === "app_install" ? "installed app" : t === "oauth" ? "login flow" : "token");
    const lines = list.map((c) => {
      const def = providerDef(c.provider);
      return `${def?.icon ?? "🔌"} <b>${def?.displayName ?? c.provider}</b> — ${escapeHtml(c.identity ?? "connected")} via ${how(c.authType)} (since ${new Date(c.connectedAt).toLocaleDateString()})`;
    });
    return ctx.reply(`🔌 <b>Connected services</b>\n\n${lines.join("\n")}\n\n/permissions for the scopes Tandem holds.`, {
      parse_mode: "HTML",
      reply_markup: settingsKeyboard.reply_markup,
    });
  });

  bot.command("disconnect", async (ctx) => {
    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");
    const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
    const arg = text.split(/\s+/)[1]?.toLowerCase();
    const list = await listConnections(user.telegramUserId);

    if (arg && providerDef(arg)) {
      if (!list.some((c) => c.provider === arg)) {
        return ctx.reply(`${providerDef(arg)?.icon ?? ""} ${arg} is not connected.`);
      }
      return ctx.reply(`Really disconnect <b>${escapeHtml(arg)}</b>?`, {
        parse_mode: "HTML",
        reply_markup: disconnectKeyboard(arg).reply_markup,
      });
    }

    if (!list.length) return ctx.reply("🔌 Nothing is connected — nothing to disconnect.");
    const buttons = list.map((c) => [
      Markup.button.callback(`🗑 ${providerDef(c.provider)?.displayName ?? c.provider}`, `disconnect:${c.provider}`),
    ]);
    buttons.push([Markup.button.callback("⬅️ Keep everything", "flow:cancel")]);
    return ctx.reply("Which service should I disconnect?", {
      reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
    });
  });

  // ── Command modules (Phases 3–9) ──────────────────────────────────
  registerGithub(bot);
  registerVercel(bot);
  registerCloudflare(bot);
  registerRender(bot);
  registerMonitoring(bot);
  registerWorkflows(bot);

  // ── Inline button callbacks ───────────────────────────────────────
  const editScreen = async (ctx: Context, text: string, keyboard: { reply_markup: unknown }) => {
    const extra = { parse_mode: "HTML" as const, reply_markup: keyboard.reply_markup as never };
    if (ctx.callbackQuery?.message) {
      try { return await ctx.editMessageText(text, extra); } catch { /* fall through */ }
    }
    return ctx.reply(text, extra);
  };

  bot.action("nav:home", (ctx) => showHome(ctx, true));
  bot.action("welcome:back", (ctx) => showHome(ctx, true));
  bot.action("welcome:get_started", (ctx) => showHome(ctx, true));
  bot.action("nav:github", (ctx) =>
    editScreen(ctx, "🐙 <b>GitHub</b>\n\nRepositories, pull requests, issues and Actions. Or type \"list my repos\".", githubKeyboard));
  bot.action("nav:vercel", (ctx) =>
    editScreen(ctx, "▲ <b>Vercel</b>\n\nProjects and production deployments. Or type \"deploy my-app\".", vercelKeyboard));
  bot.action("nav:ship", (ctx) =>
    editScreen(ctx, "🚀 <b>Ship</b>\n\nWorkflows show a full plan and ask before creating anything.", shipKeyboard));
  bot.action("nav:settings", (ctx) =>
    editScreen(ctx, "⚙️ <b>Settings</b>", settingsKeyboard));
  bot.action("nav:activity", (ctx) => cmdActivity(ctx, []));

  bot.action("welcome:connect", async (ctx) => {
    const enabled = PROVIDER_LIST.filter((p) => providerEnabled(p.name)).map((p) => ({
      name: p.name,
      label: `${p.icon} ${p.displayName}`,
    }));
    return editScreen(ctx, "🔌 <b>Connect a service</b>\n\nPick one. Log in is the easy way where available.", connectKeyboard(enabled));
  });

  bot.action("welcome:commands", (ctx) => editScreen(ctx, helpText(), Markup.inlineKeyboard([[Markup.button.callback("⬅️ Home", "nav:home")]])));
  bot.action("welcome:help", (ctx) => editScreen(ctx, helpText(), Markup.inlineKeyboard([[Markup.button.callback("⬅️ Home", "nav:home")]])));

  bot.action("flow:cancel", async (ctx) => {
    const user = await userFromCtx(ctx);
    if (user) await clearPending(user.telegramUserId);
    return editScreen(ctx, "✅ Cancelled. Nothing is pending.", Markup.inlineKeyboard([[Markup.button.callback("🏠 Home", "nav:home")]]));
  });

  bot.action("flow:genkey", async (ctx) => {
    if (!isOwnerCtx(ctx) && !(!config.isProduction && !config.ownerId && !config.ownerUsername)) {
      return ctx.reply("🔐 Only the instance owner can generate the encryption key.");
    }
    if (vaultReady()) {
      return ctx.reply("🔐 ENCRYPTION_KEY is already configured. Send /connect to continue.");
    }
    const key = generateKey();
    return ctx.reply(
      `🔐 <b>Your new encryption key</b>\n\n<code>${key}</code>\n\n` +
        `Save it as <code>ENCRYPTION_KEY</code> in Vercel environment variables, redeploy, then /connect again.\n\n` +
        `⚠️ <b>Delete this message</b> after saving.`,
      { parse_mode: "HTML" }
    );
  });

  bot.action(/^confirm:(.+)$/, async (ctx) => {
    const key = ctx.match?.[1] ?? "";
    const ran = await runConfirm(key, ctx);
    if (!ran) return ctx.reply("That confirmation expired or belongs to another user. Run the command again.");
  });

  bot.action(/^replace:([a-z_]+)$/, async (ctx) => {
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    const user = await userFromCtx(ctx);
    if (!user || !providerDef(provider)) return ctx.reply("Unknown provider.");
    await removeConnection(user.telegramUserId, provider);
    await logActivity(user.telegramUserId, provider, "disconnected", "replace");
    (ctx as unknown as { _replace?: boolean })._replace = true;
    return startConnect(ctx, provider);
  });

  bot.action(/^paste:([a-z_]+)$/, async (ctx) => {
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    const def = providerDef(provider);
    const user = await userFromCtx(ctx);
    if (!def || !user || !providerEnabled(provider)) return ctx.reply("That connect flow is not available.");
    await setPending(user.telegramUserId, { kind: `token:${provider}`, startedAt: new Date().toISOString() });
    return ctx.reply(
      `🔑 <b>Waiting for your ${def.displayName} token.</b>\n\n${escapeHtml(def.tokenHelp)}\n\n` +
        `Paste it as your next message. I will delete that message and store it encrypted. ` +
        `Expires in 10 minutes. /cancel to stop.`,
      { parse_mode: "HTML", reply_markup: cancelFlowKeyboard().reply_markup }
    );
  });

  bot.action(/^disconnect:([a-z]+)$/, async (ctx) => {
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    if (!providerDef(provider)) return ctx.reply("Unknown provider.");
    return editScreen(ctx, `Really disconnect <b>${escapeHtml(provider)}</b>?`, disconnectKeyboard(provider));
  });

  bot.action(/^connect:([a-z_]+)$/, async (ctx) => {
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    return startConnect(ctx, provider);
  });

  bot.action(/^disconnect:([a-z]+):yes$/, async (ctx) => {
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");
    const existing = await listConnections(user.telegramUserId);
    if (!existing.some((c) => c.provider === provider))
      return ctx.reply(`${providerDef(provider)?.displayName ?? provider} is not connected.`);
    await removeConnection(user.telegramUserId, provider);
    await clearPending(user.telegramUserId);
    await logActivity(user.telegramUserId, provider, "disconnected");
    return editScreen(
      ctx,
      `🗑 ${providerDef(provider)?.displayName ?? provider} disconnected.`,
      Markup.inlineKeyboard([
        [Markup.button.callback("🔌 Connect again", `connect:${provider}`), Markup.button.callback("🏠 Home", "nav:home")],
      ])
    );
  });

  bot.action("github:repos", (ctx) => cmdRepos(ctx, []));
  bot.action(/^github:repos:(\d+)$/, (ctx) => cmdRepos(ctx, [ctx.match?.[1] ?? "1"]));
  bot.action("github:create_repo", (ctx) =>
    ctx.reply('➕ Send: /create_repo &lt;name&gt; [private|public] [description]\nOr say "create a private repo called my-app".', { parse_mode: "HTML" }));
  bot.action("github:search", (ctx) => ctx.reply("🔍 Send: /search &lt;query&gt;", { parse_mode: "HTML" }));
  bot.action("github:watching", (ctx) => ctx.reply("👀 Send /watch owner/name to watch a repo, /alerts to see alert rules."));
  bot.action("deploy:vercel", (ctx) => cmdProjects(ctx, []));
  bot.action("vercel:deployments", (ctx) => cmdDeployments(ctx, []));
  bot.action("deploy:render", (ctx) => (providerEnabled("render") ? cmdServices(ctx) : comingSoon(ctx, "Render")));
  bot.action("infra:cloudflare", (ctx) => (providerEnabled("cloudflare") ? cmdZones(ctx) : comingSoon(ctx, "Cloudflare")));
  bot.action("ship:workflows", (ctx) => cmdWorkflows(ctx));
  bot.action("ship:diagnose", (ctx) => cmdRun(ctx, ["diagnose"]));
  bot.action("ship:morning", (ctx) => cmdRun(ctx, ["morning"]));
  bot.action("ship:ship_it", (ctx) =>
    ctx.reply('🚀 Send: /run ship_it &lt;name&gt; [private|public]\nI will show the full plan and ask before creating anything.', { parse_mode: "HTML" }));
  bot.action(/^soon:(.+)$/, async (ctx) => {
    const held = PROVIDER_LIST.filter((p) => !providerEnabled(p.name)).map((p) => p.displayName);
    return editScreen(
      ctx,
      `⏳ <b>${held.join(" and ") || "That"}</b> coming soon. GitHub and Vercel work today.`,
      Markup.inlineKeyboard([[Markup.button.callback("⬅️ Home", "nav:home")]])
    );
  });

  bot.action("settings:profile", async (ctx) => {
    const user = await userFromCtx(ctx);
    return editScreen(
      ctx,
      `👤 <b>Profile</b>\n\nName: ${escapeHtml(user?.firstName ?? "—")}\nTelegram: @${escapeHtml(user?.telegramUsername ?? "—")}\nWorkspace: <code>${user?.workspaceId ?? "—"}</code>`,
      settingsKeyboard
    );
  });
  bot.action("settings:connections", async (ctx) => {
    const user = await userFromCtx(ctx);
    const list = user ? await listConnections(user.telegramUserId) : [];
    return editScreen(
      ctx,
      list.length
        ? `🔌 <b>Connected</b>\n\n${list.map((c) => `${providerDef(c.provider)?.icon ?? "🔌"} ${providerDef(c.provider)?.displayName ?? c.provider}${c.identity ? ` as ${escapeHtml(c.identity)}` : ""}`).join("\n")}\n\n/disconnect to remove one.`
        : "🔌 Nothing connected yet.",
      Markup.inlineKeyboard([
        [Markup.button.callback("🔌 Connect a service", "welcome:connect")],
        [Markup.button.callback("⬅️ Home", "nav:home")],
      ])
    );
  });
  bot.action("settings:status", (ctx) => sendStatus(ctx));
  bot.action("settings:notifications", (ctx) =>
    ctx.reply("🔔 Notifications and digest are off by default. /notifications on|off and /digest on|off control them. Watched repos also need /watch plus /alerts."));

  // ── Reply-keyboard menu buttons ───────────────────────────────────
  bot.hears("🐙 GitHub", (ctx) => ctx.reply("🐙 <b>GitHub</b>", { parse_mode: "HTML", reply_markup: githubKeyboard.reply_markup }));
  bot.hears("▲ Vercel", (ctx) => ctx.reply("▲ <b>Vercel</b>", { parse_mode: "HTML", reply_markup: vercelKeyboard.reply_markup }));
  bot.hears("🚀 Ship", (ctx) => ctx.reply("🚀 <b>Ship</b>\n\nWorkflows show a full plan and ask first.", { parse_mode: "HTML", reply_markup: shipKeyboard.reply_markup }));
  bot.hears("📊 Activity", (ctx) => cmdActivity(ctx, []));
  bot.hears("🔌 Connections", async (ctx) => {
    const user = await userFromCtx(ctx);
    const list = user ? await listConnections(user.telegramUserId) : [];
    return ctx.reply(
      list.length ? `🔌 Connected: ${list.map((c) => c.provider).join(", ")}. /connections for details.` : "🔌 Nothing connected yet. /connect to add one.",
      { reply_markup: Markup.inlineKeyboard([[Markup.button.callback("🔌 Connect a service", "welcome:connect")]]).reply_markup }
    );
  });
  bot.hears("⚙️ Settings", (ctx) => ctx.reply("⚙️ <b>Settings</b>", { parse_mode: "HTML", reply_markup: settingsKeyboard.reply_markup }));
  // Old reply keyboards still on phones map to the new screens.
  bot.hears("🚀 Create", (ctx) => ctx.reply("🐙 <b>GitHub</b>", { parse_mode: "HTML", reply_markup: githubKeyboard.reply_markup }));
  bot.hears("☁️ Deployments", (ctx) => ctx.reply("▲ <b>Vercel</b>", { parse_mode: "HTML", reply_markup: vercelKeyboard.reply_markup }));
  bot.hears("🌐 Infrastructure", (ctx) =>
    providerEnabled("cloudflare") ? cmdZones(ctx) : comingSoon(ctx, "Cloudflare"));

  // ── Text: intake (tokens, DNS import) + natural language ──────────
  bot.on("text", async (ctx) => {
    const text = ctx.message.text;
    if (MENU_LABELS.has(text)) return; // menu buttons handled above
    const user = await userFromCtx(ctx);
    if (!user) return;

    if (text.startsWith("/")) {
      // Unknown slash command: suggest closest real commands.
      const typed = text.slice(1).split(/[\s@]/)[0].toLowerCase().replace(/-/g, "_");
      const known = botCommands().map((c) => c.command);
      const close = known
        .map((c) => ({ c, score: c.startsWith(typed) || typed.startsWith(c) ? 0 : Math.abs(c.length - typed.length) + (c[0] === typed[0] ? 0 : 3) }))
        .sort((a, b) => a.score - b.score)
        .slice(0, 3)
        .map((x) => `/${x.c}`);
      return ctx.reply(`🤔 I don't know /${escapeHtml(typed)}. Did you mean ${close.join(", ")}? /help lists everything.`, {
        parse_mode: "HTML",
      });
    }

    const pending = await getPending(user.telegramUserId);

    // Type-to-confirm (repo/project delete): exact text or cancel.
    if (pending?.kind === "typeconfirm") {
      const data = (pending.data ?? {}) as { actionKind?: string; args?: Record<string, unknown>; expected?: string };
      await clearPending(user.telegramUserId);
      if (text.trim() !== data.expected) {
        return ctx.reply("↩️ That did not match exactly, so nothing was deleted. Run the command again if you still want to.");
      }
      const ran = await runConfirmAction(String(data.actionKind ?? ""), ctx, data.args ?? {});
      if (!ran) return ctx.reply("That confirmation is no longer available. Run the command again.");
      return;
    }

    // Env value intake: value arrives as its own message, deleted at once,
    // then confirmed before it touches Vercel production.
    if (pending?.kind?.startsWith("envset:")) {
      const [, project, key] = pending.kind.split(":");
      const value = text;
      let deleted = true;
      try { await ctx.deleteMessage(); } catch { deleted = false; }
      await clearPending(user.telegramUserId);
      if (!deleted) {
        return ctx.reply("⚠️ I couldn't delete that message, so I did not save the value. Delete it yourself, rotate the secret if anyone saw it, then run /env set again.");
      }
      return askConfirmAction(ctx, {
        kind: "env.set",
        args: { project, key, value },
        question: `Set env <code>${escapeHtml(key)}</code> on <b>${escapeHtml(project)}</b> (production)? The value stays hidden.`,
        yesLabel: "✅ Yes, set it",
      });
    }

    // DNS import: "TYPE name content" lines.
    if (pending?.kind?.startsWith("dnsimport:")) {
      if (!providerEnabled("cloudflare")) {
        await clearPending(user.telegramUserId);
        return comingSoon(ctx, "Cloudflare");
      }
      const zone = pending.kind.slice("dnsimport:".length);
      const lines = text
        .split("\n")
        .map((l) => parseArgs(l.trim()))
        .map((p) => (p.length > 3 ? [p[0], p[1], p.slice(2).join(" ")] : p))
        .filter((p) => p.length >= 3);
      if (!lines.length) {
        return ctx.reply('Send records one per line: <code>A app 203.0.113.7</code> or <code>TXT @ "v=spf1 ~all"</code> (or /cancel).', {
          parse_mode: "HTML",
        });
      }
      await clearPending(user.telegramUserId);
      let ok = 0;
      const errors: string[] = [];
      for (const [type, name, content] of lines.slice(0, 15)) {
        try {
          const conn = await getConnection(user.telegramUserId, "cloudflare");
          if (!conn) {
            errors.push("cloudflare not connected");
            break;
          }
          await cfOps.addDns(conn.token, zone, type, name, content);
          ok++;
        } catch (err) {
          errors.push(`${type} ${name}: ${(err as Error).message.slice(0, 60)}`);
        }
      }
      return ctx.reply(
        `📥 Imported ${ok} record(s) into ${escapeHtml(zone)}.${errors.length ? `\n\nIssues:\n${errors.map((e) => `• ${escapeHtml(e)}`).join("\n")}` : ""}\n\n/dns ${escapeHtml(zone)} to verify.`,
        { parse_mode: "HTML" }
      );
    }

    // Token intake: a pending connect flow is waiting for this message.
    if (pending?.kind?.startsWith("token:")) {
      const provider = pending.kind.slice("token:".length);
      const def = providerDef(provider);
      const token = text.trim();

      if (!providerEnabled(provider)) {
        await clearPending(user.telegramUserId);
        return comingSoon(ctx, def?.displayName ?? provider);
      }
      let deleted = true;
      try {
        await ctx.deleteMessage();
      } catch {
        deleted = false;
      }
      if (!deleted) {
        await clearPending(user.telegramUserId);
        return ctx.reply(
          "⚠️ I couldn't delete your token message, so I did not save it. Delete that message yourself, rotate the token if anyone could have seen it, then run /connect again."
        );
      }

      const result = await validateToken(provider, token);
      if (!result.ok) {
        const tries = (pending.tries ?? 0) + 1;
        if (tries >= 3) {
          await clearPending(user.telegramUserId);
          return ctx.reply(
            `❌ ${escapeHtml(result.error ?? "That didn't work.")}\n\nYour token message was deleted and nothing was saved. Run /connect ${provider} when ready.`
          );
        }
        await setPending(user.telegramUserId, { ...pending, tries });
        return ctx.reply(
          `❌ ${escapeHtml(result.error ?? "That didn't work.")}\n\nThat message was deleted. Send another token, or /cancel. Expires in 10 minutes.`,
          { reply_markup: cancelFlowKeyboard().reply_markup }
        );
      }

      await saveConnection(user.telegramUserId, provider, token, result.identity);
      await clearPending(user.telegramUserId);
      await logActivity(user.telegramUserId, provider, "connected", result.identity ?? undefined);
      return ctx.reply(
        `${def?.icon ?? "🔌"} <b>${def?.displayName ?? provider} connected!</b>\n\n` +
          `Account: ${escapeHtml(result.identity ?? "verified")}\n` +
          `Token message deleted, credential encrypted in the vault.` +
          (result.warning ? `\n\n⚠️ ${escapeHtml(result.warning)}` : "") +
          `\n\nWhat next?`,
        { parse_mode: "HTML", reply_markup: connectDoneKeyboard(provider).reply_markup }
      );
    }

    // Safety net: never process or echo something that looks like a secret.
    if (looksSecret(text)) {
      try { await ctx.deleteMessage(); } catch { /* user warned below */ }
      return ctx.reply(
        "🔐 That looks like a secret, so I tried to delete it. Please <b>don't</b> paste tokens as plain messages.\n\n" +
          "Use /connect and I'll store it encrypted. If the message is still visible, delete it and rotate the secret.",
        { parse_mode: "HTML" }
      );
    }

    // Phase 7 — deterministic natural language.
    const parsed = nlpParse(text);
    if (parsed && parsed.confidence === "exact") {
      await ctx.reply(`⚡ <i>${escapeHtml(parsed.echo)}</i>…`, { parse_mode: "HTML" }).catch(() => {});
      const dispatch: Record<string, ((ctx: Context, args: string[]) => Promise<unknown>) | undefined> = {
        repos: cmdRepos,
        create_repo: cmdCreateRepo,
        deploy: cmdDeploy,
        deployments: cmdDeployments,
        projects: cmdProjects,
        zones: (ctx, args) => (providerEnabled("cloudflare") ? cmdZones(ctx) : comingSoon(ctx, "Cloudflare")),
        dns: (ctx, args) => (providerEnabled("cloudflare") ? cmdDns(ctx, args) : comingSoon(ctx, "Cloudflare")),
        "dns-add": (ctx, args) => (providerEnabled("cloudflare") ? cmdDnsAdd(ctx, args) : comingSoon(ctx, "Cloudflare")),
        purge: (ctx, args) => (providerEnabled("cloudflare") ? cmdPurge(ctx, args) : comingSoon(ctx, "Cloudflare")),
        services: (ctx, args) => (providerEnabled("render") ? cmdServices(ctx) : comingSoon(ctx, "Render")),
        restart: (ctx, args) => (providerEnabled("render") ? cmdRestart(ctx, args) : comingSoon(ctx, "Render")),
        activity: cmdActivity,
        run: cmdRun,
        workflows: (ctx) => cmdWorkflows(ctx),
        search: cmdSearch,
        star: cmdStar,
        unstar: cmdUnstar,
        fork: cmdFork,
        commits: cmdCommits,
        "commit-info": cmdCommitInfo,
        pr: cmdPr,
        issue: cmdIssue,
        "repo-edit": cmdRepoEdit,
        "repo-delete": cmdRepoDelete,
        promote: cmdPromote,
        "deployment-cancel": cmdDeploymentCancel,
        "project-delete": cmdProjectDelete,
      };
      const fn = dispatch[parsed.command];
      if (fn && parsed.requiresConfirm) {
        return void (await askConfirmAction(ctx, {
          kind: "nlp.dispatch",
          args: { command: parsed.command, args: parsed.args },
          question: `${escapeHtml(parsed.echo)}?`,
          yesLabel: "✅ Yes, do it",
        }));
      }
      if (fn) return void (await fn(ctx, parsed.args));
      if (parsed.command === "status") return void (await sendStatus(ctx));
      if (parsed.command === "connect") return void (await startConnect(ctx, parsed.args[0] ?? ""));
      if (parsed.command === "help")
        return void (await ctx.reply(helpText(), { parse_mode: "HTML" }));
      return;
    }
    if (parsed && parsed.confidence === "likely") {
      return ctx.reply(
        `💬 ${escapeHtml(parsed.echo)}`,
        { parse_mode: "HTML", reply_markup: mainMenuKeyboard.reply_markup }
      );
    }

    // Fallback — escaped, truncated, never secrets.
    return ctx.reply(
      `💬 I didn't catch that.\n\n` +
        `I understand commands like "create a private repo called my-app", "deploy my-app to vercel", ` +
        `"list my repos". Or tap /help for everything 👇`,
      { parse_mode: "HTML", reply_markup: mainMenuKeyboard.reply_markup }
    );
  });

  bot.on("message", async (ctx) => {
    if (ctx.message && "text" in ctx.message) return;
    return ctx.reply("💬 I work with text and buttons. Try /help or tap a menu button.");
  });

  // ── Error handling ────────────────────────────────────────────────
  bot.catch((err, ctx) => {
    // Name only: error objects can embed update/message content (tokens).
    console.error("Bot error:", (err as Error)?.name ?? "error");
    ctx
      ?.reply("⚠️ Something went wrong on my side. Please try again in a moment.")
      .catch(() => {});
  });

  return bot;
}
