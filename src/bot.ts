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
  welcomeKeyboard,
  connectKeyboard,
  githubKeyboard,
  deploymentsKeyboard,
  infraKeyboard,
  settingsKeyboard,
  cancelFlowKeyboard,
  disconnectKeyboard,
  connectDoneKeyboard,
  genKeyKeyboard,
} from "./keyboards.js";
import { PROVIDER_LIST, providerDef, validateToken, ProviderError } from "./providers/index.js";
import * as cfOps from "./providers/cloudflare.js";
import { vaultReady, generateKey, randomHex } from "./vault.js";
import { storageMode } from "./storage.js";
import { connectOptions, storageProvider, type OAuthProvider } from "./oauth.js";
import { parse as nlpParse } from "./nlp.js";
import { checkLimit, LIMITS } from "./ratelimit.js";
import { escapeHtml, looksSecret, runConfirm, userFromCtx, comingSoon, askConfirm, withProvider } from "./commands/shared.js";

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

export const BOT_COMMANDS = [
  { command: "start", description: "Start Tandem and initialize account" },
  { command: "help", description: "Show help and available commands" },
  { command: "commands", description: "Display the command directory" },
  { command: "connect", description: "Connect an external provider" },
  { command: "connections", description: "List connected providers" },
  { command: "disconnect", description: "Disconnect a provider" },
  { command: "repos", description: "List GitHub repositories" },
  { command: "create_repo", description: "Create a repository" },
  { command: "deploy", description: "Trigger a deployment" },
  { command: "deployments", description: "List deployments" },
  { command: "projects", description: "List Vercel projects" },
  { command: "zones", description: "List Cloudflare zones" },
  { command: "dns", description: "List DNS records" },
  { command: "services", description: "List Render services" },
  { command: "workflows", description: "List multi-step workflows" },
  { command: "run", description: "Run a workflow" },
  { command: "activity", description: "Unified activity feed" },
  { command: "watch", description: "Watch a repo for events" },
  { command: "alerts", description: "Manage alert rules" },
  { command: "status", description: "Show Tandem and integration status" },
  { command: "diagnose", description: "Run a full health check" },
  { command: "profile", description: "View account information" },
  { command: "settings", description: "Manage personal settings" },
  { command: "workspace", description: "View or switch workspace" },
  { command: "cancel", description: "Cancel an active operation" },
];

export async function registerCommands(bot: Telegraf) {
  // Telegram only accepts [a-z0-9_] in command names — normalize hyphens.
  const sanitized = BOT_COMMANDS.map((c) => ({
    ...c,
    command: c.command.replace(/-/g, "_"),
  }));
  await bot.telegram.setMyCommands(sanitized);
}

const MENU_LABELS = new Set(["🚀 Create", "🐙 GitHub", "☁️ Deployments", "🌐 Infrastructure", "📊 Activity", "⚙️ Settings"]);

// (comingSoon lives in commands/shared.ts — Cloudflare/Render launch holdback.)

// ── Connect flows (Phase 2 + OAuth) ─────────────────────────────────

async function startConnect(ctx: Context, providerRaw: string) {
  const provider = storageProvider(providerRaw as OAuthProvider);
  if (!providerEnabled(provider)) {
    return comingSoon(ctx, provider === "cloudflare" ? "Cloudflare" : "Render");
  }
  const def = providerDef(provider);
  if (!def) return ctx.reply(`Unknown provider "${escapeHtml(providerRaw)}".`);
  const user = await userFromCtx(ctx);
  if (!user) return ctx.reply("I couldn't identify your Telegram account.");

  const existing = await getConnection(user.telegramUserId, provider);
  if (existing) {
    return ctx.reply(
      `${def.icon} <b>${def.displayName}</b> is already connected${existing.identity ? ` as ${escapeHtml(existing.identity)}` : ""} (via ${escapeHtml(existing.authType)}).\n\n` +
        `Use /disconnect ${provider} first if you want to replace it.`,
      { parse_mode: "HTML" }
    );
  }

  if (!vaultReady()) {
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

  const how =
    options.length > 0
      ? `Tap <b>Log in</b> and Tandem gets access the official way — nothing to copy.`
      : `${escapeHtml(def.tokenHelp)}\n\nThen <b>paste it here</b>.`;

  return ctx.reply(
    `${def.icon} <b>Connect ${def.displayName}</b>\n\n${how}\n\n` +
      `🔒 Either way, the credential is encrypted immediately (AES-256-GCM), ` +
      `never shown back, and I'll try to delete your token message.\n\n` +
      `Send /cancel to abort.`,
    { parse_mode: "HTML", reply_markup: Markup.inlineKeyboard(buttons).reply_markup }
  );
}

// ── Help text ───────────────────────────────────────────────────────

const helpText = `
<b>Tandem — Help</b>

<b>Connect</b>
/connect — Log in with GitHub or Vercel (or paste a token)
/connections · /disconnect · /reconnect · /permissions · /integration

<b>GitHub</b>
/repos · /create_repo · /repo · /repo-edit · /repo-delete · /file · /commit
/branch · /branches · /commits · /commit-info · /search · /star · /unstar · /fork
/pr · /prs · /issue · /issues · /release · /releases · /workflow · /runs · /collaborators

<b>Vercel</b>
/projects · /create-project · /project · /project-delete · /deploy · /redeploy
/deployments · /deployment · /deployment-cancel · /promote · /env · /domains
/domain-remove · /logs

<b>Coming soon</b>
☁️ Cloudflare (zones, DNS, cache) · 🟣 Render (services, deploys)

<b>Workflows & monitoring</b>
/workflows · /run · /diagnose · /activity · /watch · /unwatch
/alerts · /digest · /history · /tasks · /notifications

<b>Account</b>
/start · /help · /commands · /profile · /status · /settings · /workspace · /cancel · /login · /logout

💬 Or just <b>talk to me</b> — "create a private repo called calder-api",
"deploy my-app to vercel", "search for auth bug", "star owner/repo",
"comment on pr 12 in owner/repo looks good", "promote dpl_x".

<i>Tandem v0.4.1 — /status shows the full build state.</i>
`.trim();

// ── Bot factory ─────────────────────────────────────────────────────

export function createBot() {
  const bot = new Telegraf(config.botToken);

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
    return next();
  });

  // ── /start ────────────────────────────────────────────────────────
  bot.start(async (ctx) => {
    const user = await userFromCtx(ctx);
    const name = escapeHtml(user?.firstName ?? "there");
    const isNew = user && user.createdAt.getTime() > Date.now() - 5000;
    const payload = ctx.startPayload ?? "";

    // OAuth deep-link results (t.me/bot?start=connected_github …).
    if (payload.startsWith("connected_")) {
      const provider = payload.slice("connected_".length);
      const def = providerDef(provider);
      if (!def) return ctx.reply("✅ Connected! Send /connections to see your services.");
      await logActivity(user?.telegramUserId ?? ctx.from!.id, provider, "connected", "via login flow");
      return ctx.reply(
        `${def.icon} <b>${def.displayName} connected!</b>\n\n` +
          `Your credential is encrypted in the vault. See everything with /connections.`,
        { parse_mode: "HTML", reply_markup: connectDoneKeyboard(provider).reply_markup }
      );
    }
    if (payload.startsWith("oauth_fail_")) {
      return ctx.reply("😕 Connection didn't finish. Send /connect to try again.");
    }

    await ctx.reply(
      `👋 Hey ${name}, welcome to <b>Tandem</b>.\n\n` +
        `Your development ecosystem, connected in one place.\n\n` +
        `🐙 <b>GitHub</b> · ▲ <b>Vercel</b> — create repositories, deploy applications ` +
        `and manage infrastructure directly from Telegram.\n` +
        `⏳ Coming soon: ☁️ Cloudflare · 🟣 Render.\n\n` +
        `✨ <b>Connect your tools. Tell Tandem what you need. Get it done.</b>\n\n` +
        (isNew ? `🆕 I've created your account and workspace.\n\n` : ``) +
        `What would you like to do first?`,
      { parse_mode: "HTML", reply_markup: welcomeKeyboard.reply_markup }
    );
    await ctx.reply("Use the menu below anytime 👇", { reply_markup: mainMenuKeyboard.reply_markup });
  });

  bot.command("help", (ctx) => ctx.reply(helpText, { parse_mode: "HTML" }));
  bot.command("commands", (ctx) => ctx.reply(helpText, { parse_mode: "HTML" }));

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
      `<b>📊 Tandem status</b> v0.4.1\n\nBot: 🟢 online\n${instanceLines}\n${lines.join("\n")}\n\n/diagnose for a full health check.`,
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
        "Tandem is built workspace-first, so team workspaces can be added later " +
        "without redesigning anything.",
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
    if (arg && (providerDef(arg) || arg === "github_app")) {
      return startConnect(ctx, arg);
    }

    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");

    // Credentials get vaulted, so the key comes first.
    if (!vaultReady()) {
      return ctx.reply(
        `🔐 <b>Encryption key required first</b>\n\n` +
          `Before I store any provider credential, Tandem needs an <b>ENCRYPTION_KEY</b> ` +
          `to lock it in the vault (AES-256-GCM).\n\n` +
          `Tap below and I'll generate one — save it in Vercel (Settings → Environment Variables), ` +
          `Redeploy, then send /connect again.`,
        { parse_mode: "HTML", reply_markup: genKeyKeyboard().reply_markup }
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
      if (!providerEnabled(p.name)) continue; // held back
      buttons.push([Markup.button.callback(`🔑 ${p.displayName} — paste a token`, `connect:${p.name}`)]);
    }
    buttons.push([Markup.button.callback("⏳ Cloudflare & Render — coming soon", "soon:more")]);
    buttons.push([Markup.button.callback("⬅️ Back", "welcome:back")]);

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
  bot.action("welcome:get_started", async (ctx) => {
    const user = await userFromCtx(ctx);
    const buttons: any[] = [];
    for (const opt of connectOptions()) {
      if (!user) break;
      if (!providerEnabled(storageProvider(opt.provider))) continue;
      const nonce = randomHex(16);
      await saveOAuthState(nonce, user.telegramUserId, opt.provider);
      buttons.push([
        Markup.button.url(opt.label, `${config.publicBaseUrl}/api/oauth/start?provider=${opt.provider}&state=${nonce}`),
      ]);
    }
    buttons.push([Markup.button.callback("🔑 Paste a token instead", "welcome:connect")]);
    return ctx.reply(
      "🚀 <b>Let's go!</b>\n\n" +
        "Step 1: Connect GitHub so Tandem can work with your repositories.\n" +
        "Step 2: Connect Vercel to deploy them.\n" +
        "Step 3: Try it — say \"create a private repo called my-app\".\n\n" +
        "Tap below to start 👇",
      { parse_mode: "HTML", reply_markup: Markup.inlineKeyboard(buttons).reply_markup }
    );
  });

  bot.action("welcome:connect", (ctx) =>
    ctx.reply("🔌 <b>Connect a service</b> — send /connect to pick one.", {
      parse_mode: "HTML",
      reply_markup: connectKeyboard.reply_markup,
    })
  );

  bot.action("welcome:commands", (ctx) => ctx.reply(helpText, { parse_mode: "HTML" }));
  bot.action("welcome:help", (ctx) => ctx.reply(helpText, { parse_mode: "HTML" }));

  bot.action("welcome:back", (ctx) =>
    ctx.reply("🏠 <b>Main menu</b>", { parse_mode: "HTML", reply_markup: welcomeKeyboard.reply_markup })
  );

  bot.action("flow:noop", (ctx) => ctx.reply("OK — paste the token here whenever you're ready (or /cancel)."));

  bot.action("flow:cancel", async (ctx) => {
    const user = await userFromCtx(ctx);
    if (user) await clearPending(user.telegramUserId);
    return ctx.reply("✅ Cancelled.");
  });

  bot.action("flow:genkey", async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const isOwner =
      (config.ownerId > 0 && ctx.from?.id === config.ownerId) ||
      (config.ownerUsername !== "" &&
        (ctx.from?.username ?? "").toLowerCase() === config.ownerUsername.toLowerCase()) ||
      (!config.isProduction && !config.ownerId && !config.ownerUsername);
    if (!isOwner) {
      return ctx.reply("🔐 Only the instance owner can generate the encryption key. Ask them to set ENCRYPTION_KEY in the deployment environment.");
    }
    if (vaultReady()) {
      return ctx.reply("🔐 ENCRYPTION_KEY is already configured. Send your token with /connect.");
    }
    const key = generateKey();
    return ctx.reply(
      `🔐 <b>Your new encryption key</b>\n\n<code>${key}</code>\n\n` +
        `Now:\n` +
        `1. Copy it\n` +
        `2. Vercel → your project → Settings → Environment Variables\n` +
        `3. Add <code>ENCRYPTION_KEY</code> with this value\n` +
        `4. Redeploy, then run /connect again\n\n` +
        `⚠️ <b>Delete this message</b> after saving — anyone with this key can unlock your stored tokens.`,
      { parse_mode: "HTML" }
    );
  });

  bot.action(/^confirm:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const key = ctx.match?.[1] ?? "";
    const ran = await runConfirm(key, ctx);
    if (!ran) return ctx.reply("That confirmation expired or belongs to another user — run the command again.");
  });

  bot.action(/^paste:([a-z_]+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    const def = providerDef(provider);
    const user = await userFromCtx(ctx);
    if (!def || !user || !providerEnabled(provider)) return ctx.reply("That connect flow is not available.");
    await setPending(user.telegramUserId, { kind: `token:${provider}`, startedAt: new Date().toISOString() });
    return ctx.reply(
      `🔑 Paste your <b>${def.displayName}</b> token now.\n\n${escapeHtml(def.tokenHelp)}\n\nI'll delete your token message and store it encrypted. /cancel to abort.`,
      { parse_mode: "HTML" }
    );
  });

  bot.action(/^disconnect:([a-z]+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    if (!providerDef(provider)) return ctx.reply("Unknown provider.");
    return ctx.reply(`Really disconnect <b>${escapeHtml(provider)}</b>?`, {
      parse_mode: "HTML",
      reply_markup: disconnectKeyboard(provider).reply_markup,
    });
  });

  bot.action(/^connect:([a-z_]+)$/, async (ctx) => {
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    return startConnect(ctx, provider);
  });

  bot.action(/^disconnect:([a-z]+):yes$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const provider = (ctx.match?.[1] ?? "").toLowerCase();
    const user = await userFromCtx(ctx);
    if (!user) return ctx.reply("I couldn't identify your Telegram account.");
    const existing = await listConnections(user.telegramUserId);
    if (!existing.some((c) => c.provider === provider))
      return ctx.reply(`${providerDef(provider)?.displayName ?? provider} is not connected.`);
    await removeConnection(user.telegramUserId, provider);
    await clearPending(user.telegramUserId);
    await logActivity(user.telegramUserId, provider, "disconnected");
    return ctx.reply(`🗑 ${providerDef(provider)?.displayName ?? provider} disconnected. Use /connect anytime to reconnect.`);
  });

  bot.action("github:repos", (ctx) => cmdRepos(ctx, []));
  bot.action("github:create_repo", (ctx) =>
    ctx.reply('➕ Send me: /create_repo <name> [private|public]\nOr just say "create a private repo called my-app".')
  );
  bot.action("deploy:vercel", (ctx) => cmdProjects(ctx, []));
  bot.action("deploy:render", (ctx) => comingSoon(ctx, "Render"));
  bot.action("infra:cloudflare", (ctx) => comingSoon(ctx, "Cloudflare"));
  bot.action(/^soon:(.+)$/, async (ctx) =>
    ctx.reply(
      "⏳ <b>Cloudflare</b> and <b>Render</b> support are coming soon to Tandem.\n\n" +
        "We're perfecting GitHub and Vercel first. They're on the roadmap and land in one of the next updates.",
      { parse_mode: "HTML" }
    )
  );

  bot.action("settings:profile", async (ctx) => {
    const user = await userFromCtx(ctx);
    return ctx.reply(
      `👤 <b>Profile</b>\n\nName: ${escapeHtml(user?.firstName ?? "—")}\nTelegram: @${escapeHtml(user?.telegramUsername ?? "—")}\nWorkspace: <code>${user?.workspaceId ?? "—"}</code>`,
      { parse_mode: "HTML" }
    );
  });

  bot.action("settings:connections", async (ctx) => {
    const user = await userFromCtx(ctx);
    const list = user ? await listConnections(user.telegramUserId) : [];
    return ctx.reply(
      list.length
        ? `🔌 Connected: ${list.map((c) => c.provider).join(", ")}\n\nUse /connections for details or /disconnect to remove one.`
        : "🔌 Nothing connected yet. Use /connect to add a service."
    );
  });

  bot.action("settings:status", async (ctx) => {
    const user = await userFromCtx(ctx);
    const lines = PROVIDER_LIST.map((p) => {
      const connected = user?.connectedProviders.includes(p.name);
      return `${connected ? "🟢" : "⚪"} ${p.displayName} — ${connected ? "connected" : "not connected"}`;
    });
    return ctx.reply(`<b>📊 Status</b>\n\nBot: 🟢 online\n\n${lines.join("\n")}`, { parse_mode: "HTML" });
  });

  // ── Reply-keyboard menu buttons ───────────────────────────────────
  bot.hears("🚀 Create", (ctx) =>
    ctx.reply("🚀 <b>Create</b>\n\nWhat would you like to create?", {
      parse_mode: "HTML",
      reply_markup: githubKeyboard.reply_markup,
    })
  );
  bot.hears("🐙 GitHub", (ctx) =>
    ctx.reply("🐙 <b>GitHub</b>", { parse_mode: "HTML", reply_markup: githubKeyboard.reply_markup })
  );
  bot.hears("☁️ Deployments", (ctx) =>
    ctx.reply("☁️ <b>Deployments</b>", { parse_mode: "HTML", reply_markup: deploymentsKeyboard.reply_markup })
  );
  bot.hears("🌐 Infrastructure", (ctx) =>
    ctx.reply("🌐 <b>Infrastructure</b>", { parse_mode: "HTML", reply_markup: infraKeyboard.reply_markup })
  );
  bot.hears("📊 Activity", (ctx) => cmdActivity(ctx, []));
  bot.hears("⚙️ Settings", (ctx) =>
    ctx.reply("⚙️ <b>Settings</b>", { parse_mode: "HTML", reply_markup: settingsKeyboard.reply_markup })
  );

  // ── Text: intake (tokens, DNS import) + natural language ──────────
  bot.on("text", async (ctx) => {
    const text = ctx.message.text;
    if (text.startsWith("/")) return; // commands handled above
    if (MENU_LABELS.has(text)) return; // menu buttons handled above
    const user = await userFromCtx(ctx);
    if (!user) return;

    const pending = await getPending(user.telegramUserId);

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
      return askConfirm(
        ctx,
        `envset:${project}:${key}`,
        `Set env <code>${escapeHtml(key)}</code> on <b>${escapeHtml(project)}</b> (production)? The value stays hidden.`,
        "✅ Yes, set it",
        async () => {
          await withProvider(ctx, "vercel", "env.set", async (conn) => {
            const vc = await import("./providers/vercel.js");
            const vars = await vc.listEnv(conn.token, project);
            const existing = vars.find((v: { key: string; id: string }) => v.key === key);
            if (existing) await vc.updateEnv(conn.token, project, existing.id, value);
            else await vc.setEnv(conn.token, project, key, value);
            return `✅ Env <code>${escapeHtml(key)}</code> ${existing ? "updated" : "set"} on ${escapeHtml(project)} (production).`;
          });
        }
      );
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
        .map((l) => l.trim().split(/\s+/))
        .filter((p) => p.length >= 3);
      if (!lines.length) {
        return ctx.reply('Send records one per line: `A app 203.0.113.7` (or /cancel).', {
          parse_mode: "Markdown",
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
        `📥 Imported ${ok} record(s) into ${escapeHtml(zone)}.${errors.length ? `\n\nIssues:\n${errors.map((e) => `• ${escapeHtml(e)}`).join("\n")}` : ""}\n\n/dns ${escapeHtml(zone)} to verify.`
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
            `❌ ${escapeHtml(result.error ?? "That didn't work.")}\n\nLet's start over — run /connect ${provider} when ready.\n\n⚠️ If you posted a token in this chat, delete that message now.`
          );
        }
        await setPending(user.telegramUserId, { ...pending, tries });
        return ctx.reply(
          `❌ ${escapeHtml(result.error ?? "That didn't work.")}\n\nSend another token, or /cancel.\n\n⚠️ If you posted a token in this chat, delete that message now.`,
          { reply_markup: cancelFlowKeyboard().reply_markup }
        );
      }

      await saveConnection(user.telegramUserId, provider, token, result.identity);
      await clearPending(user.telegramUserId);
      await logActivity(user.telegramUserId, provider, "connected", result.identity ?? undefined);
      return ctx.reply(
        `${def?.icon ?? "🔌"} <b>${def?.displayName ?? provider} connected!</b>\n\n` +
          `Account: ${escapeHtml(result.identity ?? "verified")}\n` +
          `Your credential is encrypted (AES-256-GCM) in the vault.\n\n` +
          `⚠️ If your token message is still visible, long-press it → Delete.\n\nWhat next?`,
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
      const dispatch: Record<string, (ctx: Context, args: string[]) => Promise<unknown>> = {
        repos: cmdRepos,
        create_repo: cmdCreateRepo,
        deploy: cmdDeploy,
        deployments: cmdDeployments,
        projects: cmdProjects,
        zones: (ctx) => comingSoon(ctx, "Cloudflare"),
        dns: (ctx) => comingSoon(ctx, "Cloudflare"),
        "dns-add": (ctx) => comingSoon(ctx, "Cloudflare"),
        purge: (ctx) => comingSoon(ctx, "Cloudflare"),
        services: (ctx) => comingSoon(ctx, "Render"),
        restart: (ctx) => comingSoon(ctx, "Render"),
        activity: cmdActivity,
        run: cmdRun,
        workflows: cmdWorkflows,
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
      if (fn) return void (await fn(ctx, parsed.args));
      if (parsed.command === "status") return void (await sendStatus(ctx));
      if (parsed.command === "connect") return void (await startConnect(ctx, parsed.args[0] ?? ""));
      if (parsed.command === "help")
        return void (await ctx.reply(helpText, { parse_mode: "HTML" }));
      return;
    }
    if (parsed && parsed.confidence === "likely") {
      return ctx.reply(
        `💬 ${escapeHtml(parsed.echo)}\n\n(Phase 7 understands exact phrasings — try "${escapeHtml(text.slice(0, 30))} …" more literally, or use the slash command.)`,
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
