/**
 * Cloudflare commands — zones, DNS, cache, settings.
 * Real handlers register only when ENABLE_CLOUDFLARE=true; otherwise
 * explicit commands get the coming-soon reply. /dns-check is public DoH
 * (no account needed) and always works. Exported cmd* names are stable
 * for the NLP dispatcher, which must apply the same enable gate.
 * All replies are HTML parse mode.
 */

import { Telegraf, Context } from "telegraf";
import * as cf from "../providers/cloudflare.js";
import {
  withProvider,
  escapeHtml,
  comingSoon,
  parseArgs,
  askConfirmAction,
  registerConfirmAction,
  formatError,
} from "./shared.js";
import { providerEnabled } from "../config.js";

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
  await withProvider(ctx, "cloudflare", "zones.list", async (conn) => {
    const zones = await cf.listZones(conn.token);
    if (!zones.length) return "🈳 No zones on this account.";
    return (
      `☁️ <b>Your zones</b> (${zones.length}${zones.length >= 50 ? ", first 50" : ""})\n\n` +
      zones
        .map((z) => `${z.paused ? "⏸" : "🟢"} <code>${escapeHtml(z.name)}</code> [${escapeHtml(z.status)}]`)
        .join("\n") +
      `\n\n/dns <zone> · /purge <zone> · /zone <zone>`
    );
  });
}

export async function cmdZone(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [name] = args;
  if (!name) return ctx.reply("Usage: /zone <domain>");
  await withProvider(ctx, "cloudflare", "zones.get", async (conn) => {
    const z = await cf.getZone(conn.token, name);
    const settings = await cf.zoneSettings(conn.token, z.id).catch(() => []);
    return (
      `☁️ <b>Zone ${escapeHtml(z.name)}</b>\n\n` +
      `status: ${escapeHtml(z.status)}${z.paused ? " (paused)" : ""}\n` +
      `id: <code>${escapeHtml(z.id)}</code>\n` +
      settings.map((s) => `• ${escapeHtml(s.id)}: ${escapeHtml(String(s.value).slice(0, 30))}`).join("\n") +
      `\n\n/dns ${escapeHtml(z.name)} · /purge ${escapeHtml(z.name)}`
    );
  });
}

export async function cmdDns(ctx: Context, args: string[]) {
  if (!enabled(ctx)) return;
  const [zone, pageArg] = args;
  if (!zone) return ctx.reply("Usage: /dns <domain> [page]");
  const page = Math.max(1, Number.parseInt(pageArg ?? "1", 10) || 1);
  await withProvider(ctx, "cloudflare", "dns.list", async (conn) => {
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
    async (conn) => {
      const z = await cf.getZone(conn.token, zone); // resolve before confirming
      await askConfirmAction(ctx, {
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
    async (conn) => {
      const records = await cf.listDns(conn.token, zone);
      const matched = cf.matchDnsRecords(records, idPrefix);
      if (matched.kind === "none") return `No record starting with <code>${escapeHtml(idPrefix)}</code> in ${escapeHtml(zone)}. See /dns ${escapeHtml(zone)}.`;
      if (matched.kind === "many") return ambiguousText(zone, idPrefix, matched.matches);
      const target = matched.matches[0];
      await askConfirmAction(ctx, {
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
    async (conn) => {
      const records = await cf.listDns(conn.token, zone);
      const matched = cf.matchDnsRecords(records, idPrefix);
      if (matched.kind === "none") return `No record starting with <code>${escapeHtml(idPrefix)}</code> in ${escapeHtml(zone)}. See /dns ${escapeHtml(zone)}.`;
      if (matched.kind === "many") return ambiguousText(zone, idPrefix, matched.matches);
      const target = matched.matches[0];
      await askConfirmAction(ctx, {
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
  await withProvider(ctx, "cloudflare", "zones.settings", async (conn) => {
    const settings = await cf.zoneSettings(conn.token, zone);
    return `⚙️ <b>Zone settings</b> — ${escapeHtml(zone)}\n\n${settings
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
    async (conn) => {
      const z = await cf.getZone(conn.token, zone); // resolve before confirming
      await askConfirmAction(ctx, {
        kind: "cloudflare.purge",
        args: { zone: z.name },
        question: `Purge the <b>entire cache</b> for <b>${escapeHtml(z.name)}</b> [${escapeHtml(z.status)}]? Every cached file will be re-fetched from origin.`,
        yesLabel: "🔥 Yes, purge it",
      });
    },
    { logActivity: false }
  );
}

export function register(bot: Telegraf) {
  registerConfirmAction("cloudflare.dnsAdd", async (ctx, args) => {
    await withProvider(ctx, "cloudflare", "dns.add", async (conn) => {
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
    await withProvider(ctx, "cloudflare", "dns.update", async (conn) => {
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
    await withProvider(ctx, "cloudflare", "dns.delete", async (conn) => {
      await cf.deleteDns(conn.token, String(args.zone), String(args.recordId));
      return `🗑 Deleted ${escapeHtml(String(args.label ?? "record"))} from ${escapeHtml(String(args.zone))}.`;
    });
  });
  registerConfirmAction("cloudflare.purge", async (ctx, args) => {
    await withProvider(ctx, "cloudflare", "cache.purge", async (conn) => {
      await cf.purgeCache(conn.token, String(args.zone));
      return `🔥 Cache purged for ${escapeHtml(String(args.zone))}.`;
    });
  });

  // /dns-check is public DoH: real even while Cloudflare is held back.
  bot.command(["dns-check", "dns_check"], (ctx) => cmdDnsCheck(ctx, argsOf(ctx)));

  if (!providerEnabled("cloudflare")) {
    const soon = (ctx: Context) => comingSoon(ctx, "Cloudflare");
    bot.command("zones", soon);
    bot.command("zone", soon);
    bot.command("dns", soon);
    bot.command(["dns-add", "dns_add"], soon);
    bot.command(["dns-update", "dns_update"], soon);
    bot.command(["dns-delete", "dns_delete"], soon);
    bot.command(["dns-import", "dns_import"], soon);
    bot.command(["zone-settings", "zone_settings"], soon);
    bot.command("purge", soon);
    return;
  }
  bot.command("zones", (ctx) => cmdZones(ctx, argsOf(ctx)));
  bot.command("zone", (ctx) => cmdZone(ctx, argsOf(ctx)));
  bot.command("dns", (ctx) => cmdDns(ctx, argsOf(ctx)));
  bot.command(["dns-add", "dns_add"], (ctx) => cmdDnsAdd(ctx, argsOf(ctx)));
  bot.command(["dns-update", "dns_update"], (ctx) => cmdDnsUpdate(ctx, argsOf(ctx)));
  bot.command(["dns-delete", "dns_delete"], (ctx) => cmdDnsDelete(ctx, argsOf(ctx)));
  bot.command(["dns-import", "dns_import"], (ctx) => cmdDnsImport(ctx, argsOf(ctx)));
  bot.command(["zone-settings", "zone_settings"], (ctx) => cmdZoneSettings(ctx, argsOf(ctx)));
  bot.command("purge", (ctx) => cmdPurge(ctx, argsOf(ctx)));
}
