/**
 * Shared command plumbing: connection loading, error mapping,
 * confirmation flow, activity logging, formatting.
 */

import { Context, Markup } from "telegraf";
import {
  getOrCreateUser,
  getConnection,
  listConnections,
  logActivity,
  saveConfirmation,
  consumeConfirmation,
  setPending,
  type TandemUser,
  type AuthType,
} from "../store.js";
import { encrypt, decrypt } from "../vault.js";
import { ProviderError } from "../providers/http.js";
import { providerDef } from "../providers/index.js";
import { checkLimit, checkDestructiveLimit } from "../ratelimit.js";
import { randomHex } from "../vault.js";

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Split command arguments honouring single/double quotes, so values with
 * spaces (TXT records, labels, descriptions) survive:
 *   /dns-add example.com TXT @ "v=spf1 include:x ~all"
 */
export function parseArgs(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) current += text[++i];
      else if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) { out.push(current); current = ""; started = false; }
    } else {
      current += ch;
      started = true;
    }
  }
  if (started || current) out.push(current);
  return out;
}

/**
 * Chunk Telegram HTML without ever slicing inside a tag or entity.
 * Open tags are closed at a chunk boundary and reopened in the next.
 */
export function chunkHtml(text: string, limit = 3900): string[] {
  if (text.length <= limit) return [text];
  const tokens = text.split(/(<[^>]+>|&[a-zA-Z#0-9]+;)/g).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  const open: string[] = [];
  const closing = () => [...open].reverse().map((t) => `</${t}>`).join("");
  const reopening = () => open.map((t) => `<${t}>`).join("");
  const flush = () => {
    if (!current) return;
    chunks.push(current + closing());
    current = reopening();
  };
  for (const token of tokens) {
    const tag = token.match(/^<\/?([a-zA-Z][a-zA-Z0-9]*)/);
    if (tag) {
      const name = tag[1].toLowerCase();
      if (token.startsWith("</")) {
        const i = open.lastIndexOf(name);
        if (i >= 0) open.splice(i, 1);
      } else if (!token.endsWith("/>") && name !== "br") open.push(name);
      if (current.length + token.length + closing().length > limit) flush();
      current += token;
      continue;
    }
    // Text token: split on whitespace boundaries when it alone is too long.
    let rest = token;
    while (rest) {
      const room = limit - current.length - closing().length;
      if (rest.length <= room) { current += rest; rest = ""; break; }
      let cut = rest.lastIndexOf("\n", room);
      if (cut < room * 0.5) cut = rest.lastIndexOf(" ", room);
      if (cut <= 0) cut = Math.max(room, 1);
      current += rest.slice(0, cut);
      rest = rest.slice(cut).replace(/^\n/, "");
      flush();
    }
  }
  if (current && current !== reopening()) chunks.push(current + closing());
  return chunks.filter((c) => c.replace(/<[^>]+>/g, "").trim().length > 0);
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

/**
 * Strip anything secret-shaped from text headed for chat, logs or the
 * audit trail. Provider error bodies sometimes echo the credential or
 * an Authorization header back; this is the last line of defence, not
 * a licence to put tokens in messages in the first place. Pass exact
 * known secrets (e.g. the connection token) to also remove those.
 * Ordinary ids (deployment ids, repo names) are left alone.
 */
export function redactSecrets(text: string, knownSecrets: string[] = []): string {
  let out = String(text ?? "");
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, "[redacted]") // Telegram bot token
    .replace(
      /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1$2[redacted]"
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[redacted]@");
}

/**
 * Audit-trail detail: provider + account label first, then the detail,
 * always redacted. Labels identify the account; tokens never belong.
 */
export function auditDetail(provider: string | null, accountLabel: string | undefined, detail?: string): string {
  const head = provider ? (accountLabel ? `${provider}/${accountLabel}` : provider) : accountLabel;
  const body = detail ? redactSecrets(detail).slice(0, 300) : "";
  return redactSecrets([head, body].filter(Boolean).join(" — ")).slice(0, 400);
}

/** logActivity with provider + account label in the detail, redacted. */
export async function logAccountActivity(
  userId: number,
  provider: string | null,
  accountLabel: string | undefined,
  action: string,
  detail?: string
): Promise<void> {
  await logActivity(userId, provider, action, auditDetail(provider, accountLabel, detail) || undefined);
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
  /** Multi-account identity of the account this token belongs to. */
  accountId: string;
  /** Display label of that account. Never a token; safe to show/log. */
  label: string;
  teamId?: string;
  teamSlug?: string;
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
  opts: { logActivity?: boolean; accountId?: string; detail?: string } = {}
): Promise<void> {
  const user = await userFromCtx(ctx);
  if (!user) return void (await ctx.reply("I couldn't identify your Telegram account."));

  const limit = checkLimit(user.telegramUserId, "providerCalls");
  if (!limit.ok) {
    return void (await ctx.reply(`⏳ Provider calls are rate limited — try again in ${limit.retryAfterSec}s.`));
  }

  // Active account by default; opts.accountId targets a specific one.
  const conn = await getConnection(user.telegramUserId, provider, opts.accountId);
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
    const result = await fn(
      {
        authType: conn.authType,
        token: conn.token,
        identity: conn.identity,
        accountId: conn.accountId,
        label: conn.label,
        teamId: conn.teamId,
        teamSlug: conn.teamSlug,
      },
      user
    );
    // Log only after the operation actually succeeded. Callers that merely
    // ask for confirmation pass logActivity:false; the confirmed run logs.
    // Detail carries provider + account label, never the token.
    if (opts.logActivity !== false)
      await logAccountActivity(user.telegramUserId, provider, conn.label, action, opts.detail).catch(() => {});
    const replyChunked = async (text: string, extra?: Record<string, unknown>) => {
      const chunks = chunkHtml(text);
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
    // Provider bodies can echo credentials back; redact before chat.
    const message = redactSecrets(err.message).slice(0, 500);
    const hint = err.hint ? redactSecrets(err.hint).slice(0, 300) : "";
    return `❌ ${escapeHtml(message)}${hint ? `\n\n💡 ${escapeHtml(hint)}` : ""}`;
  }
  console.error("Tandem error:", (err as Error)?.name ?? "error");
  return "❌ Something went wrong on my side. Please try again in a moment.";
}

// ── Destructive-action confirmations ────────────────────────────────
//
// Every confirmation is bound to the provider account it was asked
// against (provider + accountId + label in the descriptor). Execution
// re-checks that the SAME account is still the active one; if the user
// switched accounts, disconnected it, or it vanished, the action is
// refused with an honest message instead of running against whichever
// account happens to be active now. Callers may pass the binding
// explicitly; otherwise it is inferred from the action kind (gh.*,
// vercel.*, cloudflare.*, render.*, env.set, nlp.dispatch, …) and
// resolved against the currently active account at ask time.

export interface AccountBinding {
  provider: string;
  accountId?: string;
  accountLabel?: string;
}

const KIND_PROVIDER: Record<string, string> = {
  gh: "github",
  github: "github",
  vercel: "vercel",
  cloudflare: "cloudflare",
  render: "render",
  env: "vercel", // env.set writes Vercel env vars
};

/** Provider a confirmation kind belongs to, when it can be inferred. */
export function providerForConfirmKind(
  kind: string,
  args: Record<string, unknown> = {}
): string | undefined {
  if (typeof args.provider === "string" && args.provider) return args.provider;
  if (kind === "monitoring.watch" || kind === "monitoring.unwatch") return "github";
  if (kind === "nlp.dispatch") {
    const command = String(args.command ?? "");
    if (["star", "unstar", "fork", "pr", "issue"].includes(command)) return "github";
    if (["worker-deploy", "worker-delete"].includes(command)) return "cloudflare";
    if (["service-scale", "service-suspend", "service-resume"].includes(command)) return "render";
    if (command === "account-use") {
      const inner = Array.isArray(args.args) ? String(args.args[0] ?? "") : "";
      return ["github", "vercel", "cloudflare", "render"].includes(inner) ? inner : undefined;
    }
    return undefined;
  }
  const prefix = kind.split(/[._]/)[0];
  return KIND_PROVIDER[prefix];
}

function bindingFromArgs(args: Record<string, unknown>): Partial<AccountBinding> {
  const embedded = args.__account;
  if (embedded && typeof embedded === "object") {
    const e = embedded as Record<string, unknown>;
    return {
      provider: typeof e.provider === "string" ? e.provider : undefined,
      accountId: typeof e.accountId === "string" ? e.accountId : undefined,
      accountLabel: typeof e.accountLabel === "string" ? e.accountLabel : undefined,
    };
  }
  return {
    accountId: typeof args.accountId === "string" ? args.accountId : undefined,
    accountLabel: typeof args.accountLabel === "string" ? args.accountLabel : undefined,
  };
}

/**
 * Resolve the account binding for a confirmation: explicit opts win,
 * then args, then kind inference; a known provider with no accountId
 * binds to the account active right now. Returns undefined only when
 * no provider can be determined (purely local actions like alert
 * removal), which then run unbound as before.
 */
export async function resolveAccountBinding(
  ownerId: number,
  kind: string,
  args: Record<string, unknown> = {},
  explicit: Partial<AccountBinding> = {}
): Promise<AccountBinding | undefined> {
  const fromArgs = bindingFromArgs(args);
  const provider = explicit.provider ?? fromArgs.provider ?? providerForConfirmKind(kind, args);
  if (!provider) return undefined;
  let accountId = explicit.accountId ?? fromArgs.accountId;
  let accountLabel = explicit.accountLabel ?? fromArgs.accountLabel;
  if (!accountId) {
    const active = await getConnection(ownerId, provider).catch(() => undefined);
    if (active) {
      accountId = active.accountId;
      accountLabel ??= active.label;
    } else {
      // Nothing connected to bind to; the handler's own connect prompt
      // is the honest outcome, not a phantom account binding.
      return undefined;
    }
  } else if (!accountLabel) {
    const all = await listConnections(ownerId, provider).catch(() => []);
    accountLabel = all.find((c) => c.accountId === accountId)?.label;
  }
  return { provider, accountId, accountLabel };
}

/** Pure match check, exported for tests. */
export function checkAccountMatch(
  binding: AccountBinding,
  active: { accountId: string; label: string } | undefined
): { ok: true } | { ok: false; message: string } {
  const wanted = binding.accountLabel ?? binding.accountId ?? "the confirmed account";
  if (!binding.accountId) return { ok: true }; // provider-only binding
  if (!active) {
    return {
      ok: false,
      message:
        `🚫 Not run: this was confirmed for ${binding.provider} account <b>${escapeHtml(wanted)}</b>, ` +
        `but no ${escapeHtml(binding.provider)} account is connected now. Reconnect it and run the command again.`,
    };
  }
  if (active.accountId !== binding.accountId) {
    return {
      ok: false,
      message:
        `🚫 Not run: this was confirmed for ${binding.provider} account <b>${escapeHtml(wanted)}</b>, ` +
        `but the active ${escapeHtml(binding.provider)} account is now <b>${escapeHtml(active.label)}</b>. ` +
        `Switch back to ${escapeHtml(wanted)} and run the command again if you still want it.`,
    };
  }
  return { ok: true };
}

/** Re-check a binding against the currently active account. */
export async function verifyAccountBinding(
  ownerId: number,
  binding: AccountBinding | undefined
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!binding?.accountId) return { ok: true };
  const active = await getConnection(ownerId, binding.provider).catch(() => undefined);
  return checkAccountMatch(binding, active);
}

/** Account line appended to confirmation prompts. */
export function accountPromptLine(binding: AccountBinding | undefined, question = ""): string {
  if (!binding) return "";
  const label = binding.accountLabel ?? binding.accountId;
  if (!label) return `\nAccount: <b>${escapeHtml(binding.provider)}</b> (active account)`;
  if (question.includes(escapeHtml(label))) return "";
  return `\nAccount: <b>${escapeHtml(label)}</b> (${escapeHtml(binding.provider)})`;
}

type ConfirmFn = () => Promise<void>;
interface ConfirmEntry {
  ownerId: number;
  chatId: number;
  expiresAt: number;
  run: ConfirmFn;
  binding?: AccountBinding;
}
// In-memory by necessity (closures). On serverless, a confirmation created
// on one instance cannot run on another; it expires and the user retries.
// It can never run for the wrong user/chat: binding is checked below.
const confirmRegistry = new Map<string, ConfirmEntry>();

export async function askConfirm(
  ctx: Context,
  key: string,
  question: string,
  yesLabel: string,
  run: ConfirmFn,
  bindingOpts: Partial<AccountBinding> = {}
) {
  const ownerId = ctx.from?.id ?? 0;
  const binding = bindingOpts.provider
    ? await resolveAccountBinding(ownerId, key, {}, bindingOpts)
    : undefined;
  const limit = checkDestructiveLimit(ownerId, binding?.provider, binding?.accountId);
  if (!limit.ok) {
    return ctx.reply(`⏳ Too many destructive actions — try again in ${limit.retryAfterSec}s.`);
  }
  const scopedKey = `${ownerId}:${randomHex(8)}:${key}`.slice(0, 56);
  confirmRegistry.set(scopedKey, {
    ownerId,
    chatId: ctx.chat?.id ?? 0,
    expiresAt: Date.now() + 10 * 60 * 1000,
    run,
    binding,
  });
  setTimeout(() => confirmRegistry.delete(scopedKey), 10 * 60 * 1000).unref?.();
  return ctx.reply(`⚠️ ${question}${accountPromptLine(binding, question)}`, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback(yesLabel, `confirm:${scopedKey}`)],
      [Markup.button.callback("🚫 Cancel", "flow:cancel")],
    ]).reply_markup,
  });
}

// ── Persisted confirmations ─────────────────────────────────────────
// Serializable action descriptors stored in the DB (args encrypted), so a
// Confirm tap works on any serverless instance. Handlers register by kind
// at bot startup; askConfirmAction is the preferred API for new code.

export type ConfirmActionHandler = (
  ctx: Context,
  args: Record<string, unknown>,
  binding?: AccountBinding
) => Promise<void>;
const confirmActions = new Map<string, ConfirmActionHandler>();

export function registerConfirmAction(kind: string, handler: ConfirmActionHandler): void {
  confirmActions.set(kind, handler);
}

export async function askConfirmAction(
  ctx: Context,
  opts: {
    kind: string;
    args: Record<string, unknown>;
    question: string;
    yesLabel: string;
    provider?: string;
    accountId?: string;
    accountLabel?: string;
  }
) {
  const ownerId = ctx.from?.id ?? 0;
  const binding = await resolveAccountBinding(ownerId, opts.kind, opts.args, {
    provider: opts.provider,
    accountId: opts.accountId,
    accountLabel: opts.accountLabel,
  });
  // Destructive bucket keyed user + provider + account where known.
  const limit = checkDestructiveLimit(ownerId, binding?.provider, binding?.accountId);
  if (!limit.ok) {
    return ctx.reply(`⏳ Too many destructive actions — try again in ${limit.retryAfterSec}s.`);
  }
  const id = randomHex(12);
  // Binding rides in the descriptor fields AND inside the encrypted args
  // (__account), so execution can re-check it even for older rows.
  const args = binding ? { ...opts.args, __account: binding } : opts.args;
  await saveConfirmation(id, {
    kind: opts.kind,
    argsEnc: encrypt(JSON.stringify(args), `${ownerId}:confirm`),
    ownerId,
    chatId: ctx.chat?.id ?? 0,
    expiresAt: Date.now() + 10 * 60 * 1000,
    provider: binding?.provider,
    accountId: binding?.accountId,
    accountLabel: binding?.accountLabel,
  });
  return ctx.reply(
    `⚠️ ${opts.question}${accountPromptLine(binding, opts.question)}\n\n<i>This confirmation expires in 10 minutes.</i>`,
    {
      parse_mode: "HTML",
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback(opts.yesLabel, `confirm:${id}`)],
        [Markup.button.callback("🚫 Cancel", "flow:cancel")],
      ]).reply_markup,
    }
  );
}

/**
 * Type-to-confirm for the most destructive actions (repo/project delete).
 * Sets a visible pending flow; bot.ts executes the descriptor only when
 * the user types the exact expected text. The pending flow is bound to
 * the account active at ask time (binding in pending data and in args,
 * so runConfirmAction re-checks it without bot.ts changes).
 */
export async function askTypeConfirm(
  ctx: Context,
  opts: {
    kind: string;
    args: Record<string, unknown>;
    expected: string;
    prompt: string;
    provider?: string;
    accountId?: string;
    accountLabel?: string;
  }
) {
  const ownerId = ctx.from?.id ?? 0;
  const binding = await resolveAccountBinding(ownerId, opts.kind, opts.args, {
    provider: opts.provider,
    accountId: opts.accountId,
    accountLabel: opts.accountLabel,
  });
  const limit = checkDestructiveLimit(ownerId, binding?.provider, binding?.accountId);
  if (!limit.ok) {
    return ctx.reply(`⏳ Too many destructive actions — try again in ${limit.retryAfterSec}s.`);
  }
  const args = binding ? { ...opts.args, __account: binding } : opts.args;
  await setPending(ownerId, {
    kind: "typeconfirm",
    startedAt: new Date().toISOString(),
    data: {
      actionKind: opts.kind,
      args,
      expected: opts.expected,
      provider: binding?.provider,
      accountId: binding?.accountId,
      accountLabel: binding?.accountLabel,
    },
  });
  return ctx.reply(
    `⚠️ ${opts.prompt}${accountPromptLine(binding, opts.prompt)}\n\nType <code>${escapeHtml(opts.expected)}</code> exactly to confirm, or /cancel. ` +
      `This expires in 10 minutes.`,
    { parse_mode: "HTML" }
  );
}

/** Binding stored on a pending flow, for callers that execute it. */
export function pendingAccountBinding(data: Record<string, unknown> | undefined): AccountBinding | undefined {
  if (!data || typeof data.provider !== "string" || !data.provider) return undefined;
  return {
    provider: data.provider,
    accountId: typeof data.accountId === "string" ? data.accountId : undefined,
    accountLabel: typeof data.accountLabel === "string" ? data.accountLabel : undefined,
  };
}

export async function runConfirmAction(
  kind: string,
  ctx: Context,
  args: Record<string, unknown>,
  binding?: AccountBinding
): Promise<boolean> {
  const handler = confirmActions.get(kind);
  if (!handler) return false;
  // Binding from the descriptor, the pending flow, or the args themselves.
  const effective =
    binding ??
    (() => {
      const fromArgs = bindingFromArgs(args);
      const provider = fromArgs.provider ?? providerForConfirmKind(kind, args);
      return provider
        ? { provider, accountId: fromArgs.accountId, accountLabel: fromArgs.accountLabel }
        : undefined;
    })();
  const check = await verifyAccountBinding(ctx.from?.id ?? 0, effective);
  if (!check.ok) {
    await ctx.reply(check.message, { parse_mode: "HTML" }).catch(() => {});
    return true; // handled: refused, never silently dropped or rerouted
  }
  const { __account: _binding, ...cleanArgs } = args;
  await handler(ctx, cleanArgs, effective);
  return true;
}

export async function runConfirm(key: string, ctx: Context): Promise<boolean> {
  // Persisted descriptor first (works across instances).
  const stored = await consumeConfirmation(key).catch(() => null);
  if (stored) {
    if (stored.ownerId !== (ctx.from?.id ?? -1) || stored.chatId !== (ctx.chat?.id ?? -1)) return false;
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(decrypt(stored.argsEnc, `${stored.ownerId}:confirm`)) as Record<string, unknown>;
    } catch {
      return false;
    }
    const binding: AccountBinding | undefined = stored.provider
      ? { provider: stored.provider, accountId: stored.accountId, accountLabel: stored.accountLabel }
      : undefined;
    return runConfirmAction(stored.kind, ctx, args, binding);
  }
  const entry = confirmRegistry.get(key);
  if (!entry) return false;
  // Only the requesting user, in the same chat, may confirm.
  if (entry.ownerId !== (ctx.from?.id ?? -1) || entry.chatId !== (ctx.chat?.id ?? -1)) return false;
  confirmRegistry.delete(key);
  if (Date.now() > entry.expiresAt) return false;
  const check = await verifyAccountBinding(entry.ownerId, entry.binding);
  if (!check.ok) {
    await ctx.reply(check.message, { parse_mode: "HTML" }).catch(() => {});
    return true;
  }
  await entry.run();
  return true;
}

// ── Coming-soon placeholder ────────────────────────────────────────

export function comingSoon(ctx: Context, feature: string) {
  return ctx.reply(
    `⏳ <b>${escapeHtml(feature)} is built but switched off on this deployment.</b>\n\n` +
      `The owner enables it with ENABLE_CLOUDFLARE=true / ENABLE_RENDER=true; until then its commands stay off rather than half-working.\n\n` +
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
