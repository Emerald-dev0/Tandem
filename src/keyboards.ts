import { Markup } from "telegraf";

/**
 * One navigation model: a persistent reply keyboard for the top level and
 * inline screens that edit in place, always with Back to the parent.
 * No stub slots: held-back providers get no buttons until they are enabled.
 */

export const mainMenuKeyboard = Markup.keyboard([
  ["🐙 GitHub", "▲ Vercel"],
  ["🚀 Ship", "📊 Activity"],
  ["🔌 Connections", "⚙️ Settings"],
]).resize();

/** State-aware home screen. Connected providers lead, connect fills gaps. */
export function homeKeyboard(connected: string[]) {
  const has = (p: string) => connected.includes(p);
  const rows: ReturnType<typeof Markup.button.callback>[][] = [
    [
      Markup.button.callback(has("github") ? "🐙 GitHub" : "🐙 Connect GitHub", has("github") ? "nav:github" : "connect:github"),
      Markup.button.callback(has("vercel") ? "▲ Vercel" : "▲ Connect Vercel", has("vercel") ? "nav:vercel" : "connect:vercel"),
    ],
    [
      Markup.button.callback("🚀 Ship", "nav:ship"),
      Markup.button.callback("📊 Activity", "nav:activity"),
    ],
    [
      Markup.button.callback("🔌 Connections", "settings:connections"),
      Markup.button.callback("⚙️ Settings", "nav:settings"),
    ],
    [Markup.button.callback("❓ Help", "welcome:help")],
  ];
  return Markup.inlineKeyboard(rows);
}

export const githubKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("📂 Repositories", "github:repos"), Markup.button.callback("➕ New repository", "github:create_repo")],
  [Markup.button.callback("🔍 Search", "github:search"), Markup.button.callback("👀 Watching", "github:watching")],
  [Markup.button.callback("⬅️ Home", "nav:home")],
]);

export const vercelKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("📦 Projects", "deploy:vercel"), Markup.button.callback("🚀 Deployments", "vercel:deployments")],
  [Markup.button.callback("⬅️ Home", "nav:home")],
]);

export const shipKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("🚀 Ship it: repo + project + deploy", "ship:ship_it")],
  [Markup.button.callback("🩺 Diagnose", "ship:diagnose"), Markup.button.callback("🌅 Morning brief", "ship:morning")],
  [Markup.button.callback("📋 All workflows", "ship:workflows")],
  [Markup.button.callback("⬅️ Home", "nav:home")],
]);

export const settingsKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("👤 Profile", "settings:profile"), Markup.button.callback("🔌 Connections", "settings:connections")],
  [Markup.button.callback("📊 Status", "settings:status"), Markup.button.callback("🔔 Notifications", "settings:notifications")],
  [Markup.button.callback("⬅️ Home", "nav:home")],
]);

/** Only enabled providers get buttons. Caller passes enabled provider names. */
export function connectKeyboard(enabled: { name: string; label: string }[]) {
  const rows = enabled.map((p) => [Markup.button.callback(p.label, `connect:${p.name}`)]);
  rows.push([Markup.button.callback("⬅️ Home", "nav:home")]);
  return Markup.inlineKeyboard(rows);
}

export function cancelFlowKeyboard() {
  return Markup.inlineKeyboard([[Markup.button.callback("🚫 Cancel", "flow:cancel")]]);
}

/** Minimal account shape keyboards need. Labels only, never tokens. */
export interface AccountButton {
  provider: string;
  accountId: string;
  label: string;
  active: boolean;
}

export interface ProviderAccountsGroup {
  name: string;
  displayName: string;
  icon: string;
  accounts: AccountButton[];
  /** False for held-back providers: existing accounts can still be removed. */
  canAdd: boolean;
}

const shortLabel = (label: string, max = 30) =>
  label.length > max ? `${label.slice(0, max - 1)}…` : label;

/**
 * Connections screen: tap an account to make it active (● marks the active
 * one), 🗑 disconnects only that account, and every enabled provider gets
 * its own Add account button.
 */
export function connectionsKeyboard(groups: ProviderAccountsGroup[]) {
  const rows: ReturnType<typeof Markup.button.callback>[][] = [];
  for (const group of groups) {
    for (const account of group.accounts) {
      rows.push([
        Markup.button.callback(
          `${account.active ? "●" : "○"} ${group.icon} ${shortLabel(account.label)}${account.active ? " (active)" : ""}`,
          `conn:switch:${account.provider}:${account.accountId}`
        ),
        Markup.button.callback("🗑", `conn:disc:${account.provider}:${account.accountId}`),
      ]);
    }
    if (group.canAdd) {
      rows.push([
        Markup.button.callback(
          `➕ Add ${group.displayName} account`,
          `conn:add:${group.name}`
        ),
      ]);
    }
  }
  rows.push([Markup.button.callback("⬅️ Home", "nav:home")]);
  return Markup.inlineKeyboard(rows);
}

/**
 * Explicit choice shown before connecting a provider that already has
 * accounts: add a new one, or replace one named account. Nothing is
 * overwritten until the user picks.
 */
export function connectChoiceKeyboard(
  provider: string,
  displayName: string,
  accounts: AccountButton[]
) {
  const rows: ReturnType<typeof Markup.button.callback>[][] = [
    [Markup.button.callback(`➕ Add another ${displayName} account`, `conn:mode:add:${provider}`)],
  ];
  for (const account of accounts) {
    rows.push([
      Markup.button.callback(
        `🔁 Replace ${shortLabel(account.label)}${account.active ? " (active)" : ""}`,
        `conn:mode:replace:${provider}:${account.accountId}`
      ),
    ]);
  }
  rows.push([
    Markup.button.callback("🔌 Manage accounts", "settings:connections"),
    Markup.button.callback("⬅️ Home", "nav:home"),
  ]);
  return Markup.inlineKeyboard(rows);
}

/**
 * Provider screen (GitHub/Vercel): the usual actions, plus an account
 * switcher when more than one account is connected, Add account, and a
 * way into the full connections screen.
 */
export function providerScreenKeyboard(provider: string, accounts: AccountButton[]) {
  const rows: ReturnType<typeof Markup.button.callback>[][] =
    provider === "github"
      ? [
          [Markup.button.callback("📂 Repositories", "github:repos"), Markup.button.callback("➕ New repository", "github:create_repo")],
          [Markup.button.callback("🔍 Search", "github:search"), Markup.button.callback("👀 Watching", "github:watching")],
        ]
      : provider === "vercel"
        ? [
            [Markup.button.callback("📦 Projects", "deploy:vercel"), Markup.button.callback("🚀 Deployments", "vercel:deployments")],
          ]
        : [];
  if (accounts.length === 0) {
    rows.push([Markup.button.callback("🔌 Connect account", `connect:${provider}`)]);
  } else if (accounts.length > 1) {
    for (const account of accounts) {
      rows.push([
        Markup.button.callback(
          `${account.active ? "●" : "○"} ${shortLabel(account.label)}${account.active ? " (active)" : " — switch"}`,
          `conn:switch:${provider}:${account.accountId}:p`
        ),
      ]);
    }
  }
  rows.push([
    Markup.button.callback("➕ Add account", `conn:add:${provider}`),
    Markup.button.callback("🔌 Accounts", "settings:connections"),
  ]);
  rows.push([Markup.button.callback("⬅️ Home", "nav:home")]);
  return Markup.inlineKeyboard(rows);
}

/**
 * Disconnect confirmation for ONE account. The button names the account
 * label so there is no doubt which credential is about to be deleted.
 * Without an accountId it keeps the legacy provider-wide callback, which
 * bot.ts only honours when a single account exists.
 */
export function disconnectKeyboard(provider: string, accountId?: string, label?: string) {
  const yes = accountId
    ? Markup.button.callback(
        `🗑 Yes, disconnect ${shortLabel(label ?? provider, 36)}`,
        `conn:discyes:${provider}:${accountId}`
      )
    : Markup.button.callback(`🗑 Yes, disconnect ${provider}`, `disconnect:${provider}:yes`);
  return Markup.inlineKeyboard([
    [yes],
    [Markup.button.callback("⬅️ Keep it", "settings:connections")],
  ]);
}

/** Next action depends on what just connected. Momentum, not a dead end. */
export function connectDoneKeyboard(provider: string) {
  const next: Record<string, [string, string]> = {
    github: ["📂 List my repositories", "github:repos"],
    vercel: ["📦 My Vercel projects", "deploy:vercel"],
    cloudflare: ["🌐 My zones", "infra:cloudflare"],
    render: ["🟣 My services", "deploy:render"],
  };
  const rows: ReturnType<typeof Markup.button.callback>[][] = [];
  if (next[provider]) rows.push([Markup.button.callback(next[provider][0], next[provider][1])]);
  rows.push([
    Markup.button.callback("➕ Add another account", `conn:add:${provider}`),
    Markup.button.callback("🔌 Accounts", "settings:connections"),
  ]);
  rows.push([
    Markup.button.callback("🔌 Connect another service", "welcome:connect"),
    Markup.button.callback("🏠 Home", "nav:home"),
  ]);
  return Markup.inlineKeyboard(rows);
}

export function genKeyKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("🔐 Generate encryption key", "flow:genkey")],
    [Markup.button.callback("🚫 Cancel", "flow:cancel")],
  ]);
}

// Legacy names kept as aliases so older callbacks in scrollback still land
// somewhere sane; bot.ts routes them to the home screen.
export const welcomeKeyboard = homeKeyboard([]);
export const deploymentsKeyboard = vercelKeyboard;
export const infraKeyboard = Markup.inlineKeyboard([
  [Markup.button.callback("🌐 Cloudflare zones", "infra:cloudflare")],
  [Markup.button.callback("⬅️ Home", "nav:home")],
]);
