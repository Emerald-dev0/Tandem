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

export function disconnectKeyboard(provider: string) {
  return Markup.inlineKeyboard([
    [Markup.button.callback(`🗑 Yes, disconnect ${provider}`, `disconnect:${provider}:yes`)],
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
    Markup.button.callback("🔌 Connect another", "welcome:connect"),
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
