/**
 * Shared command plumbing: connection loading, error mapping,
 * confirmation flow, activity logging, formatting.
 */

import { Context, Markup } from "telegraf";
import {
  getOrCreateUser,
  getConnection,
  logActivity,
  type TandemUser,
  type AuthType,
} from "../store.js";
import { ProviderError } from "../providers/http.js";
import { providerDef } from "../providers/index.js";
import { checkLimit } from "../ratelimit.js";
import { randomHex } from "../vault.js";

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Only https URLs may land in href attributes. */
export function safeHref(url: string): string {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" ? escapeHtml(u.toString()) : "#";
  } catch {
    return "#";
  }
}

/** Anything that looks like a provider/bot token must never be echoed. */
export function looksSecret(text: string): boolean {
  const t = String(text ?? "").trim();
  if (
    /(ghp_|gho_|ghu_|ghs_|github_pat_|sk-[A-Za-z0-9]|glpat-|xox[baprs]-|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9]|^\s*\d+:[A-Za-z0-9_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(t)
  )
    return true;
  // Generic provider tokens (Vercel/Cloudflare/Render style): one long
  // opaque token with no spaces. Ordinary sentences never match.
  return /^[A-Za-z0-9._~+/=-]{32,}$/.test(t) && /[A-Za-z]/.test(t) && /[0-9]/.test(t);
}

export async function userFromCtx(ctx: Context): Promise<TandemUser | null> {
  const from = ctx.from;
  if (!from) return null;
  return getOrCreateUser({
    telegramUserId: from.id,
    telegramUsername: from.username,
    firstName: from.first_name,
    languageCode: from.language_code,
  });
}

export interface ProviderConn {
  authType: AuthType;
  token: string;
  identity?: string;
}

export interface ProviderResult {
  text: string;
  extra?: Record<string, unknown>;
}

/**
 * Run a provider operation with connection + rate limit + error mapping
 * + activity logging. Replies with a connect prompt when not connected.
 * `fn` may return a plain HTML string or { text, extra } for buttons.
 */
export async function withProvider(
  ctx: Context,
  provider: string,
  action: string,
  fn: (conn: ProviderConn, user: TandemUser) => Promise<string | ProviderResult | void>,
  opts: { logActivity?: boolean } = {}
): Promise<void> {
  const user = await userFromCtx(ctx);
  if (!user) return void (await ctx.reply("I couldn't identify your Telegram account."));

  const limit = checkLimit(user.telegramUserId, "providerCalls");
  if (!limit.ok) {
    return void (await ctx.reply(`⏳ Provider calls are rate limited — try again in ${limit.retryAfterSec}s.`));
  }

  const conn = await getConnection(user.telegramUserId, provider);
  if (!conn) {
    const def = providerDef(provider);
    const { connectOptions, storageProvider } = await import("../oauth.js");
    const canLogin = connectOptions().some((o) => storageProvider(o.provider) === provider);
    return void (await ctx.reply(
      `${def?.icon ?? "🔌"} <b>${def?.displayName ?? provider} isn't connected yet.</b>\n\n` +
        (canLogin
          ? `Use /connect ${provider} — log in in one tap, nothing to copy (or paste a token if you prefer).`
          : `Use /connect ${provider} and paste a token — one-tap Log in buttons appear there once the OAuth apps are configured.`),
      { parse_mode: "HTML" }
    ));
  }

  try {
    const result = await fn({ authType: conn.authType, token: conn.token, identity: conn.identity }, user);
    // Log only after the operation actually succeeded. Callers that merely
    // ask for confirmation pass logActivity:false; the confirmed run logs.
    if (opts.logActivity !== false)
      await logActivity(user.telegramUserId, provider, action).catch(() => {});
    const replyChunked = async (text: string, extra?: Record<string, unknown>) => {
      const chunks: string[] = [];
      let current = "";
      for (const line of text.split("\n")) {
        if (current && current.length + line.length + 1 > 3900) {
          chunks.push(current);
          current = line.slice(0, 3900);
        } else current = current ? `${current}\n${line}` : line;
      }
      if (current) chunks.push(current);
      for (let i = 0; i < chunks.length; i++) {
        await ctx.reply(chunks[i], {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(i === chunks.length - 1 ? (extra ?? {}) : {}),
        } as Parameters<typeof ctx.reply>[1]);
      }
    };
    if (typeof result === "string") {
      await replyChunked(result);
    } else if (result && typeof result.text === "string") {
      await replyChunked(result.text, result.extra);
    }
  } catch (err) {
    await ctx.reply(formatError(err), { parse_mode: "HTML" });
  }
}

export function formatError(err: unknown): string {
  if (err instanceof ProviderError) {
    return `❌ ${escapeHtml(err.message.slice(0, 500))}${err.hint ? `\n\n💡 ${escapeHtml(err.hint.slice(0, 300))}` : ""}`;
  }
  console.error("Tandem error:", (err as Error)?.name ?? "error");
  return "❌ Something went wrong on my side. Please try again in a moment.";
}

// ── Destructive-action confirmations ────────────────────────────────

type ConfirmFn = () => Promise<void>;
interface ConfirmEntry {
  ownerId: number;
  chatId: number;
  expiresAt: number;
  run: ConfirmFn;
}
// In-memory by necessity (closures). On serverless, a confirmation created
// on one instance cannot run on another; it expires and the user retries.
// It can never run for the wrong user/chat: binding is checked below.
const confirmRegistry = new Map<string, ConfirmEntry>();

export function askConfirm(ctx: Context, key: string, question: string, yesLabel: string, run: ConfirmFn) {
  const ownerId = ctx.from?.id ?? 0;
  const limit = checkLimit(ownerId, "destructive");
  if (!limit.ok) {
    return ctx.reply(`⏳ Too many destructive actions — try again in ${limit.retryAfterSec}s.`);
  }
  const scopedKey = `${ownerId}:${randomHex(8)}:${key}`.slice(0, 56);
  confirmRegistry.set(scopedKey, {
    ownerId,
    chatId: ctx.chat?.id ?? 0,
    expiresAt: Date.now() + 10 * 60 * 1000,
    run,
  });
  setTimeout(() => confirmRegistry.delete(scopedKey), 10 * 60 * 1000).unref?.();
  return ctx.reply(`⚠️ ${question}`, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback(yesLabel, `confirm:${scopedKey}`)],
      [Markup.button.callback("🚫 Cancel", "flow:cancel")],
    ]).reply_markup,
  });
}

export async function runConfirm(key: string, ctx: Context): Promise<boolean> {
  const entry = confirmRegistry.get(key);
  if (!entry) return false;
  // Only the requesting user, in the same chat, may confirm.
  if (entry.ownerId !== (ctx.from?.id ?? -1) || entry.chatId !== (ctx.chat?.id ?? -1)) return false;
  confirmRegistry.delete(key);
  if (Date.now() > entry.expiresAt) return false;
  await entry.run();
  return true;
}

// ── Coming-soon placeholder ────────────────────────────────────────

export function comingSoon(ctx: Context, feature: string) {
  return ctx.reply(
    `⏳ <b>${escapeHtml(feature)} support is coming soon to Tandem.</b>\n\n` +
      `We're perfecting <b>GitHub</b> and <b>Vercel</b> first — ${escapeHtml(feature)} is on the roadmap and lands in one of the next updates.\n\n` +
      `Meanwhile /repos, /deploy, /search and friends all work today.`,
    { parse_mode: "HTML" }
  );
}

// ── Formatting helpers ──────────────────────────────────────────────

export function fmtAgo(isoOrMs?: string | number): string {
  if (!isoOrMs) return "";
  const t = typeof isoOrMs === "number" ? isoOrMs : new Date(isoOrMs).getTime();
  const diff = Date.now() - t;
  if (diff < 60_000) return "just now";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
  return `${Math.floor(diff / 86400_000)}d ago`;
}

export function chunk<T>(rows: T[], per: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += per) out.push(rows.slice(i, i + per));
  return out;
}
