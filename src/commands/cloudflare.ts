/**
 * Cloudflare commands — zones, DNS, cache, settings, security level,
 * analytics, Workers/Pages/R2/KV/D1 inventories.
 * Real handlers register only when ENABLE_CLOUDFLARE=true; otherwise
 * explicit commands get the coming-soon reply. /dns-check is public DoH
 * (no account needed) and always works. Exported cmd* names are stable
 * for the NLP dispatcher, which must apply the same enable gate.
 * All replies are HTML parse mode.
 *
 * Multi-account: commands act on the ACTIVE Cloudflare account only,
 * label it in headers/confirmations, and bind confirmations to that
 * accountId. Account-scoped inventories also name the Cloudflare
 * account they read (tokens can see several; /cf-accounts lists them).
 *
 * Tap-to-act callbacks: cf:zone:<domain> zone details.
 */

import { Telegraf, Context, Markup } from "telegraf";
import * as cf from "../providers/cloudflare.js";
import {
  withProvider,
  escapeHtml,
  comingSoon,
  parseArgs,
  askConfirmAction,
  registerConfirmAction,
  formatError,
  fmtAgo,
} from "./shared.js";
import { providerEnabled } from "../config.js";
import { getConnection, logActivity } from "../store.js";
import { checkLimit } from "../ratelimit.js";

export { matchDnsRecords } from "../providers/cloudflare.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

const enabled = (ctx: Context): boolean => {
  if (providerEnabled("cloudflare")) return true;
  void comingSoon(ctx, "Cloudflare");
  return false;
};


type Acct = NonNullable<Awaited<ReturnType<typeof getConnection>>>;

async function activeAcct(userId: number): Promise<Acct | undefined> {
  return getConnection(userId, "cloudflare");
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

/** Execute a confirmed action on the account it was confirmed for. */
async function runBound(
  ctx: Context,
  action: string,
  args: Record<string, unknown>,
  fn: (acct: Acct) => Promise<string>
): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!providerEnabled("cloudflare")) return void comingSoon(ctx, "Cloudflare");
  const limit = checkLimit(userId, "providerCalls");
  if (!limit.ok) {
    await ctx.reply(`⏳ Provider calls are rate limited — try again in ${limit.retryAfterSec}s.`);
    return;
  }
  const boundId = typeof args.accountId === "string" && args.accountId ? args.accountId : undefined;
  const acct = await getConnection(userId, "cloudflare", boundId);
  if (!acct) {
    await ctx.reply(
      `❌ That Cloudflare account${args.accountLabel ? ` (<b>${escapeHtml(String(args.accountLabel))}</b>)` : ""} is no longer connected, so nothing was done.`,
      { parse_mode: "HTML" }
    );
    return;
  }
  try {
    const text = await fn(acct);
    await logActivity(userId, "cloudflare", action).catch(() => {});
    await ctx.reply(text + acctLine(acct), {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    await ctx.reply(formatError(err), { parse_mode: "HTML" });
  }
}

const DNS_PAGE_SIZE = 20;

/**
 * Content may arrive quoted as one arg ("v=spf1 include:x ~all") or as
 * several bare words; join everything and peel a trailing "proxied" flag.
 */
export function splitDnsContent(parts: string[]): { content: string; proxied: boolean } {
  const rest = [...parts];
  let proxied = false;
  if (rest.length > 1 && rest[rest.length - 1].toLowerCase() === "proxied") {
    proxied = true;
    rest.pop();
  }
  return { content: rest.join(" ").trim(), proxied };
}

function recordLine(r: cf.DnsRecord): string {
  return `<code>${escapeHtml(r.type.padEnd(5))}</code> ${escapeHtml(r.name)} → ${escapeHtml(r.content)}${r.proxied ? " 🟠" : ""} <i>#${escapeHtml(r.id.slice(0, 12))}</i>`;
}

function ambiguousText(zone: string, prefix: string, matches: cf.DnsRecord[]): string {
  return (
    `⚠️ <code>${escapeHtml(prefix)}</code> matches ${matches.length} records in <b>${escapeHtml(zone)}</b> — I won't guess. ` +
    `Re-run with a longer prefix or the full id:\n\n` +
    matches.map((r) => `${recordLine(r)}\n  <code>${escapeHtml(r.id)}</code>`).join("\n")
  );
}

export async function cmdZones(ctx: Context, _args: string[] = []) {
  if (!enabled(ctx)) return;
  await withProvider(ctx, "cloudflare", "zones.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const zones = await cf.listZones(conn.token);
    if (!zones.length) return `🈳 No zones on this account.${acctLine(acct)}`;
    const text =
      `☁️ <b>Your zones</b> (${zones.length}${zones.length >= 50 ? ", first 50" : ""})${acctLine(acct)}\n\n` +
      zones
        .map((z) => `${z.paused ? "⏸" : "🟢"} <code>${escapeHtml(z.name)}</code> [${escapeHtml(z.status)}]`)
        .join("\n") +
      `\n\n/dns <zone> · /purge <zone> · /zone <zone> · /workers · /pages`;
    const buttons = zones
      .slice(0, 8)
      .filter((z) => /^[A-Za-z0-9.-]{1,50}$/.test(z.name))
      .map((z) => [Markup.button.callback(`☁️ ${z.name}`, `cf:zone:${z.name}`)]);
    return buttons.length
      ? { text, extra: { reply_markup: Markup.inlineKeyboard(buttons).reply_markup } }
      : text;
  });
}

export async function cmdZone(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [name] = args;
  if (!name) return ctx.reply("Usage: /zone <domain>");
  await withProvider(ctx, "cloudflare", "zones.get", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const z = await cf.getZone(conn.token, name);
    const settings = await cf.zoneSettings(conn.token, z.id).catch(() => []);
    return (
      `☁️ <b>Zone ${escapeHtml(z.name)}</b>${acctLine(acct)}\n\n` +
      `status: ${escapeHtml(z.status)}${z.paused ? " (paused)" : ""}\n` +
      `id: <code>${escapeHtml(z.id)}</code>\n` +
      settings.map((s) => `• ${escapeHtml(s.id)}: ${escapeHtml(String(s.value).slice(0, 30))}`).join("\n") +
      `\n\n/dns ${escapeHtml(z.name)} · /purge ${escapeHtml(z.name)} · /security-level ${escapeHtml(z.name)} · /analytics ${escapeHtml(z.name)}`
    );
  });
}

export async function cmdDns(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, pageArg] = args;
  if (!zone) return ctx.reply("Usage: /dns <domain> [page]");
  const page = Math.max(1, Number.parseInt(pageArg ?? "1", 10) || 1);
  await withProvider(ctx, "cloudflare", "dns.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const records = await cf.listDns(conn.token, zone);
    if (!records.length) return `🌐 <b>DNS records</b> — ${escapeHtml(zone)}\n\n🈳 No records.`;
    const pages = Math.ceil(records.length / DNS_PAGE_SIZE);
    if (page > pages)
      return `🌐 <b>DNS records</b> — ${escapeHtml(zone)}\n\nPage ${page} doesn't exist: ${records.length} records, ${pages} page(s). Try /dns ${escapeHtml(zone)} ${pages}.`;
    const slice = records.slice((page - 1) * DNS_PAGE_SIZE, page * DNS_PAGE_SIZE);
    const from = (page - 1) * DNS_PAGE_SIZE + 1;
    const to = from + slice.length - 1;
    return (
      `🌐 <b>DNS records</b> — ${escapeHtml(zone)} (showing ${from}–${to} of ${records.length}, page ${page}/${pages})\n\n` +
      slice.map(recordLine).join("\n") +
      (page < pages ? `\n\n/dns ${escapeHtml(zone)} ${page + 1} for the next page` : "") +
      `\n/dns-add ${escapeHtml(zone)} A app 203.0.113.7\n/dns-delete ${escapeHtml(zone)} <id-prefix>`
    );
  });
}

export async function cmdDnsAdd(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, type, name, ...rest] = args;
  const { content, proxied } = splitDnsContent(rest);
  if (!zone || !type || !name || !content) {
    return ctx.reply(
      "Usage: /dns-add <domain> <TYPE> <name> <content> [proxied]\n" +
        'Examples:\n/dns-add example.com CNAME www example.com proxied\n/dns-add example.com TXT @ "v=spf1 include:_spf.example.com ~all"\n/dns-add example.com MX @ "10 mail.example.com"',
      { parse_mode: "HTML" }
    );
  }
  if (!cf.DNS_TYPES.includes(type.toUpperCase() as (typeof cf.DNS_TYPES)[number]))
    return ctx.reply(`Unsupported DNS type <code>${escapeHtml(type)}</code>. Supported: ${cf.DNS_TYPES.join(", ")}.`, {
      parse_mode: "HTML",
    });
  await withProvider(
    ctx,
    "cloudflare",
    "dns.add",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const z = await cf.getZone(conn.token, zone); // resolve before confirming
      await askBoundConfirm(ctx, acct, {
        kind: "cloudflare.dnsAdd",
        args: { zone: z.name, type: type.toUpperCase(), name, content, proxied },
        question: `Add DNS <code>${escapeHtml(type.toUpperCase())}</code> ${escapeHtml(name)} → ${escapeHtml(content)}${proxied ? " (proxied 🟠)" : ""} in <b>${escapeHtml(z.name)}</b>?`,
        yesLabel: "✅ Yes, add it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdDnsUpdate(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, idPrefix, type, name, ...rest] = args;
  const { content, proxied } = splitDnsContent(rest);
  // Arity: zone, id, type, name AND content are all required — never
  // confirm an update with a missing (undefined) content.
  if (!zone || !idPrefix || !type || !name || !content) {
    return ctx.reply(
      "Usage: /dns-update <domain> <id-prefix> <TYPE> <name> <content> [proxied]\n" +
        'Example: /dns-update example.com a1b2c3d4 TXT @ "v=spf1 include:_spf.example.com ~all"',
      { parse_mode: "HTML" }
    );
  }
  if (!cf.DNS_TYPES.includes(type.toUpperCase() as (typeof cf.DNS_TYPES)[number]))
    return ctx.reply(`Unsupported DNS type <code>${escapeHtml(type)}</code>. Supported: ${cf.DNS_TYPES.join(", ")}.`, {
      parse_mode: "HTML",
    });
  await withProvider(
    ctx,
    "cloudflare",
    "dns.update",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const records = await cf.listDns(conn.token, zone);
      const matched = cf.matchDnsRecords(records, idPrefix);
      if (matched.kind === "none") return `No record starting with <code>${escapeHtml(idPrefix)}</code> in ${escapeHtml(zone)}. See /dns ${escapeHtml(zone)}.`;
      if (matched.kind === "many") return ambiguousText(zone, idPrefix, matched.matches);
      const target = matched.matches[0];
      await askBoundConfirm(ctx, acct, {
        kind: "cloudflare.dnsUpdate",
        args: { zone, recordId: target.id, type: type.toUpperCase(), name, content, proxied },
        question:
          `Update DNS record in <b>${escapeHtml(zone)}</b>?\n\n` +
          `Now: <code>${escapeHtml(target.type)}</code> ${escapeHtml(target.name)} → ${escapeHtml(target.content)}${target.proxied ? " 🟠" : ""}\n` +
          `New: <code>${escapeHtml(type.toUpperCase())}</code> ${escapeHtml(name)} → ${escapeHtml(content)}${proxied ? " 🟠" : ""}\n` +
          `id: <code>${escapeHtml(target.id)}</code>`,
        yesLabel: "✅ Yes, update it",
      });
    },
    { logActivity: false }
  );
}

export async function cmdDnsDelete(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, idPrefix] = args;
  if (!zone || !idPrefix) return ctx.reply("Usage: /dns-delete <domain> <id-prefix>\n(id prefixes are shown by /dns)");
  await withProvider(
    ctx,
    "cloudflare",
    "dns.delete",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const records = await cf.listDns(conn.token, zone);
      const matched = cf.matchDnsRecords(records, idPrefix);
      if (matched.kind === "none") return `No record starting with <code>${escapeHtml(idPrefix)}</code> in ${escapeHtml(zone)}. See /dns ${escapeHtml(zone)}.`;
      if (matched.kind === "many") return ambiguousText(zone, idPrefix, matched.matches);
      const target = matched.matches[0];
      await askBoundConfirm(ctx, acct, {
        kind: "cloudflare.dnsDelete",
        args: { zone, recordId: target.id, label: `${target.type} ${target.name}` },
        question:
          `Delete DNS record in <b>${escapeHtml(zone)}</b>?\n\n` +
          `<code>${escapeHtml(target.type)}</code> ${escapeHtml(target.name)} → ${escapeHtml(target.content)}${target.proxied ? " 🟠" : ""}\n` +
          `id: <code>${escapeHtml(target.id)}</code>`,
        yesLabel: "🗑 Yes, delete it",
      });
    },
    { logActivity: false }
  );
}

/** Public DNS lookup — no Cloudflare connection (or enable flag) needed. */
export async function cmdDnsCheck(ctx: Context, args: string[]) {
  const [name, type] = args;
  if (!name) return ctx.reply("Usage: /dns-check <name> [TYPE=A]\nResolves public DNS so you can verify records.");
  try {
    const check = await cf.dnsCheck(name, (type ?? "A").toUpperCase());
    return ctx.reply(
      `🔍 <b>${escapeHtml(check.name)}</b> (${escapeHtml(check.type)})\n\n${check.answers.map((a) => `• ${escapeHtml(a)}`).join("\n") || "no public answers yet"}`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    return ctx.reply(formatError(err), { parse_mode: "HTML" });
  }
}

export async function cmdDnsImport(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone] = args;
  if (!zone) return ctx.reply("Usage: /dns-import <domain>\nThen paste records, one per line: TYPE name content");
  const { setPending, getPending } = await import("../store.js");
  const user = ctx.from;
  if (!user) return;
  const existing = await getPending(user.id);
  await setPending(user.id, {
    kind: `dnsimport:${zone}`,
    startedAt: new Date().toISOString(),
    tries: existing?.tries ?? 0,
    data: { zone },
  });
  return ctx.reply(
    `📥 Paste your DNS records for <b>${escapeHtml(zone)}</b> — one per line:\n<code>A app 203.0.113.7</code>\n<code>CNAME www app</code>\n<code>TXT @ v=spf1 include:_spf.example.com ~all</code>\n\n/cancel to abort.`,
    { parse_mode: "HTML" }
  );
}

export async function cmdZoneSettings(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone] = args;
  if (!zone) return ctx.reply("Usage: /zone-settings <domain>");
  await withProvider(ctx, "cloudflare", "zones.settings", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const settings = await cf.zoneSettings(conn.token, zone);
    return `⚙️ <b>Zone settings</b> — ${escapeHtml(zone)}${acctLine(acct)}\n\n${settings
      .map((s) => `• ${escapeHtml(s.id)}: ${escapeHtml(String(s.value).slice(0, 40))}`)
      .join("\n")}`;
  });
}

export async function cmdPurge(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone] = args;
  if (!zone) return ctx.reply("Usage: /purge <domain>");
  await withProvider(
    ctx,
    "cloudflare",
    "cache.purge",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const z = await cf.getZone(conn.token, zone); // resolve before confirming
      await askBoundConfirm(ctx, acct, {
        kind: "cloudflare.purge",
        args: { zone: z.name },
        question: `Purge the <b>entire cache</b> for <b>${escapeHtml(z.name)}</b> [${escapeHtml(z.status)}]? Every cached file will be re-fetched from origin.`,
        yesLabel: "🔥 Yes, purge it",
      });
    },
    { logActivity: false }
  );
}


// ── Accounts, Workers, Pages, R2, KV, D1, security, analytics ──────

function cfAccountNote(account: cf.CfAccount, total: number): string {
  return (
    `\n☁️ Cloudflare account: <b>${escapeHtml(account.name)}</b> (<code>${escapeHtml(account.id)}</code>)` +
    (total > 1
      ? `\n<i>This token sees ${total} Cloudflare accounts; showing the first. Pass an account id from /cf-accounts to read another.</i>`
      : "")
  );
}

export async function cmdCfAccounts(ctx: Context, _args: string[] = []) {
  if (!enabled(ctx)) return;
  await withProvider(ctx, "cloudflare", "accounts.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const accounts = await cf.listAccounts(conn.token);
    if (!accounts.length) return `🈳 This token can't see any Cloudflare account.${acctLine(acct)}`;
    return (
      `☁️ <b>Cloudflare accounts</b> (${accounts.length})${acctLine(acct)}\n\n` +
      accounts.map((a) => `• <b>${escapeHtml(a.name)}</b>\n  <code>${escapeHtml(a.id)}</code>`).join("\n") +
      `\n\n/workers [account-id] · /pages [account-id] · /r2 [account-id] · /kv [account-id] · /d1 [account-id]`
    );
  });
}

export async function cmdWorkers(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [accountId] = args;
  await withProvider(ctx, "cloudflare", "workers.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const { account, accountTotal, workers } = await cf.listWorkers(conn.token, accountId);
    return (
      `⚡ <b>Workers</b> (${workers.length})${acctLine(acct)}${cfAccountNote(account, accountTotal)}\n\n` +
      (workers
        .map((w) => `• <code>${escapeHtml(w.id)}</code>${w.usageModel ? ` (${escapeHtml(w.usageModel)})` : ""} <i>${fmtAgo(w.modifiedOn)}</i>`)
        .join("\n") || "🈳 No Workers scripts on this account.")
    );
  });
}

export async function cmdPages(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [accountId] = args;
  await withProvider(ctx, "cloudflare", "pages.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const { account, accountTotal, projects } = await cf.listPagesProjects(conn.token, accountId);
    return (
      `📄 <b>Pages projects</b> (${projects.length}${projects.length >= 50 ? ", first 50" : ""})${acctLine(acct)}${cfAccountNote(account, accountTotal)}\n\n` +
      (projects
        .map(
          (p) =>
            `• <b>${escapeHtml(p.name)}</b>${p.subdomain ? ` — https://${escapeHtml(p.subdomain)}` : ""}` +
            `${p.productionBranch ? `\n  branch <code>${escapeHtml(p.productionBranch)}</code>` : ""}` +
            `${p.latestDeploymentStatus ? ` · latest deploy: ${escapeHtml(p.latestDeploymentStatus)}` : ""}`
        )
        .join("\n") || "🈳 No Pages projects on this account.")
    );
  });
}

export async function cmdR2(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [accountId] = args;
  await withProvider(ctx, "cloudflare", "r2.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const { account, accountTotal, buckets } = await cf.listR2Buckets(conn.token, accountId);
    return (
      `🪣 <b>R2 buckets</b> (${buckets.length})${acctLine(acct)}${cfAccountNote(account, accountTotal)}\n\n` +
      (buckets
        .map((b) => `• <code>${escapeHtml(b.name)}</code>${b.location ? ` (${escapeHtml(b.location)})` : ""} <i>${fmtAgo(b.creationDate)}</i>`)
        .join("\n") || "🈳 No R2 buckets on this account.")
    );
  });
}

export async function cmdKv(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [accountId] = args;
  await withProvider(ctx, "cloudflare", "kv.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const { account, accountTotal, namespaces } = await cf.listKvNamespaces(conn.token, accountId);
    return (
      `🗄 <b>KV namespaces</b> (${namespaces.length}${namespaces.length >= 100 ? ", first 100" : ""})${acctLine(acct)}${cfAccountNote(account, accountTotal)}\n\n` +
      (namespaces
        .map((n) => `• <b>${escapeHtml(n.title)}</b>\n  <code>${escapeHtml(n.id)}</code>`)
        .join("\n") || "🈳 No KV namespaces on this account.")
    );
  });
}

export async function cmdD1(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [accountId] = args;
  await withProvider(ctx, "cloudflare", "d1.list", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const { account, accountTotal, databases } = await cf.listD1Databases(conn.token, accountId);
    return (
      `🗃 <b>D1 databases</b> (${databases.length}${databases.length >= 100 ? ", first 100" : ""})${acctLine(acct)}${cfAccountNote(account, accountTotal)}\n\n` +
      (databases
        .map((d) => `• <b>${escapeHtml(d.name)}</b>${d.version ? ` (${escapeHtml(d.version)})` : ""} <i>${fmtAgo(d.createdAt)}</i>\n  <code>${escapeHtml(d.uuid)}</code>`)
        .join("\n") || "🈳 No D1 databases on this account.")
    );
  });
}

/** /security-level <zone> [off|essentially_off|low|medium|high|under_attack] */
export async function cmdSecurityLevel(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, levelArg] = args;
  if (!zone)
    return ctx.reply(
      `Usage: /security-level <domain> [level]\nLevels: ${cf.SECURITY_LEVELS.join(", ")}. Without a level, shows the current one.`
    );
  const level = levelArg?.toLowerCase().replace(/-/g, "_");
  if (level && !cf.SECURITY_LEVELS.includes(level as cf.SecurityLevel))
    return ctx.reply(`Level must be one of: ${cf.SECURITY_LEVELS.join(", ")}.`);
  if (!level) {
    await withProvider(ctx, "cloudflare", "zones.security_level", async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const current = await cf.getSecurityLevel(conn.token, zone);
      return (
        `🛡 <b>Security level</b> — ${escapeHtml(current.zone.name)}${acctLine(acct)}\n\n` +
        `Current: <b>${escapeHtml(current.level)}</b>\n\n` +
        `/security-level ${escapeHtml(current.zone.name)} low|medium|high|under_attack to change it (confirms first).`
      );
    });
    return;
  }
  await withProvider(
    ctx,
    "cloudflare",
    "zones.security_level",
    async (conn, user) => {
      const acct = await activeAcct(user.telegramUserId);
      const current = await cf.getSecurityLevel(conn.token, zone);
      if (current.level === level)
        return `🛡 <b>${escapeHtml(current.zone.name)}</b> is already at security level <b>${escapeHtml(level)}</b>.${acctLine(acct)}`;
      await askBoundConfirm(ctx, acct, {
        kind: "cloudflare.securityLevel",
        args: { zone: current.zone.name, level, from: current.level },
        question:
          `Set security level for <b>${escapeHtml(current.zone.name)}</b> from <b>${escapeHtml(current.level)}</b> to <b>${escapeHtml(level)}</b>?` +
          (level === "under_attack"
            ? `\n\n⚠️ Under Attack Mode shows every visitor a browser check for ~5 seconds. Use it during an attack, then turn it back down.`
            : level === "off" || level === "essentially_off"
              ? `\n\n⚠️ This largely disables Cloudflare's visitor challenges for the zone.`
              : ""),
        yesLabel: `🛡 Yes, set ${level}`,
      });
    },
    { logActivity: false }
  );
}

/** /analytics <zone> [days=7] */
export async function cmdAnalytics(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, daysArg] = args;
  if (!zone) return ctx.reply("Usage: /analytics <domain> [days=7]");
  const days = Math.min(30, Math.max(1, Number.parseInt(daysArg ?? "7", 10) || 7));
  await withProvider(ctx, "cloudflare", "zones.analytics", async (conn, user) => {
    const acct = await activeAcct(user.telegramUserId);
    const a = await cf.zoneAnalytics(conn.token, zone, days);
    const mb = (a.bytes / 1_000_000).toFixed(1);
    const cachePct = a.requests ? Math.round((a.cachedRequests / a.requests) * 100) : 0;
    return (
      `📊 <b>Analytics</b> — ${escapeHtml(a.zone.name)} (last ${a.days} day(s))${acctLine(acct)}\n\n` +
      `Requests: <b>${a.requests.toLocaleString()}</b>\n` +
      `Bandwidth: <b>${mb} MB</b>\n` +
      `Cached requests: ${a.cachedRequests.toLocaleString()} (${cachePct}%)\n` +
      `Unique visitors (summed daily): ${a.uniques.toLocaleString()}\n` +
      `Threats stopped: ${a.threats.toLocaleString()}`
    );
  });
}

export function register(bot: Telegraf) {
  registerConfirmAction("cloudflare.dnsAdd", async (ctx, args) => {
    await runBound(ctx, "dns.add", args, async (acct) => {
      const conn = acct;
      const r = await cf.addDns(
        conn.token,
        String(args.zone),
        String(args.type),
        String(args.name),
        String(args.content),
        Boolean(args.proxied)
      );
      return `✅ DNS added: <code>${escapeHtml(r.type)}</code> ${escapeHtml(r.name)} → ${escapeHtml(r.content)}${r.proxied ? " 🟠" : ""} <i>#${escapeHtml(r.id.slice(0, 12))}</i>`;
    });
  });
  registerConfirmAction("cloudflare.dnsUpdate", async (ctx, args) => {
    await runBound(ctx, "dns.update", args, async (acct) => {
      const conn = acct;
      const r = await cf.updateDns(conn.token, String(args.zone), String(args.recordId), {
        type: String(args.type),
        name: String(args.name),
        content: String(args.content),
        proxied: Boolean(args.proxied),
      });
      return `✅ Updated: <code>${escapeHtml(r.type)}</code> ${escapeHtml(r.name)} → ${escapeHtml(r.content)}${r.proxied ? " 🟠" : ""}`;
    });
  });
  registerConfirmAction("cloudflare.dnsDelete", async (ctx, args) => {
    await runBound(ctx, "dns.delete", args, async (acct) => {
      const conn = acct;
      await cf.deleteDns(conn.token, String(args.zone), String(args.recordId));
      return `🗑 Deleted ${escapeHtml(String(args.label ?? "record"))} from ${escapeHtml(String(args.zone))}.`;
    });
  });
  registerConfirmAction("cloudflare.purge", async (ctx, args) => {
    await runBound(ctx, "cache.purge", args, async (acct) => {
      const conn = acct;
      await cf.purgeCache(conn.token, String(args.zone));
      return `🔥 Cache purged for ${escapeHtml(String(args.zone))}.`;
    });
  });

  registerConfirmAction("cloudflare.securityLevel", async (ctx, args) => {
    await runBound(ctx, "zones.security_level", args, async (acct) => {
      const r = await cf.setSecurityLevel(
        acct.token,
        String(args.zone),
        String(args.level) as cf.SecurityLevel
      );
      return `🛡 Security level for <b>${escapeHtml(r.zone.name)}</b> set to <b>${escapeHtml(r.level)}</b>.`;
    });
  });

  // /dns-check is public DoH: real even while Cloudflare is held back.
  bot.command(["dns-check", "dns_check"], (ctx) => cmdDnsCheck(ctx, argsOf(ctx)));

  bot.action(/^cf:zone:([A-Za-z0-9.-]+)$/, async (ctx) => {
    try { await ctx.answerCbQuery(); } catch { /* ignore */ }
    if (!providerEnabled("cloudflare")) return comingSoon(ctx, "Cloudflare");
    return cmdZone(ctx, [String(ctx.match?.[1] ?? "")]);
  });

  const commands: [string | string[], (ctx: Context) => Promise<unknown>][] = [
    ["zones", (ctx) => cmdZones(ctx, argsOf(ctx))],
    ["zone", (ctx) => cmdZone(ctx, argsOf(ctx))],
    ["dns", (ctx) => cmdDns(ctx, argsOf(ctx))],
    [["dns-add", "dns_add"], (ctx) => cmdDnsAdd(ctx, argsOf(ctx))],
    [["dns-update", "dns_update"], (ctx) => cmdDnsUpdate(ctx, argsOf(ctx))],
    [["dns-delete", "dns_delete"], (ctx) => cmdDnsDelete(ctx, argsOf(ctx))],
    [["dns-import", "dns_import"], (ctx) => cmdDnsImport(ctx, argsOf(ctx))],
    [["zone-settings", "zone_settings"], (ctx) => cmdZoneSettings(ctx, argsOf(ctx))],
    ["purge", (ctx) => cmdPurge(ctx, argsOf(ctx))],
    [["cf-accounts", "cf_accounts"], (ctx) => cmdCfAccounts(ctx, argsOf(ctx))],
    ["workers", (ctx) => cmdWorkers(ctx, argsOf(ctx))],
    ["pages", (ctx) => cmdPages(ctx, argsOf(ctx))],
    ["r2", (ctx) => cmdR2(ctx, argsOf(ctx))],
    ["kv", (ctx) => cmdKv(ctx, argsOf(ctx))],
    ["d1", (ctx) => cmdD1(ctx, argsOf(ctx))],
    [["security-level", "security_level"], (ctx) => cmdSecurityLevel(ctx, argsOf(ctx))],
    ["analytics", (ctx) => cmdAnalytics(ctx, argsOf(ctx))],
  ];
  if (!providerEnabled("cloudflare")) {
    const soon = (ctx: Context) => comingSoon(ctx, "Cloudflare");
    for (const [name] of commands) bot.command(name as never, soon);
    return;
  }
  for (const [name, handler] of commands) bot.command(name as never, handler as never);
}
