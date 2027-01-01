/**
 * Cloudflare provider — zones, DNS records, cache purge, zone settings.
 * API: https://developers.cloudflare.com/api/
 */

import { pfetch, ProviderError } from "./http.js";
import type { ValidationResult } from "./index.js";

const API = "https://api.cloudflare.com/client/v4";

async function cf(token: string, url: string, opts: Parameters<typeof pfetch>[2] = {}) {
  const data = await pfetch(url, token, opts);
  if (data && data.success === false) {
    const msg = (data.errors ?? []).map((e: any) => e.message).join("; ") || "unknown error";
    throw new ProviderError(`Cloudflare said: ${msg}`);
  }
  return data?.result ?? data;
}

export async function validateCloudflare(token: string): Promise<ValidationResult> {
  // /user/tokens/verify only works for API tokens; an OAuth token can fail
  // there while being perfectly valid. Accept the credential if ANY
  // authenticated endpoint answers: token verify, /user, or zone list.
  let verifyError: unknown = null;
  try {
    const verify = await pfetch(`${API}/user/tokens/verify`, token);
    if (verify?.result?.status === "active") {
      let identity = "active Cloudflare token";
      try {
        const user = await cf(token, `${API}/user`);
        if (user?.email) identity = user.email;
      } catch {
        /* /user needs User:Read — optional */
      }
      return { ok: true, identity };
    }
    verifyError = new Error("token not active");
  } catch (err) {
    verifyError = err;
  }
  // OAuth path (or a token verify can't see): prove it against real reads.
  try {
    const user = await cf(token, `${API}/user`);
    if (user?.email || user?.id) return { ok: true, identity: user.email ?? "your Cloudflare account" };
  } catch {
    /* fall through to zones */
  }
  try {
    const zones = await cf(token, `${API}/zones?per_page=1`);
    if (Array.isArray(zones)) return { ok: true, identity: "your Cloudflare account" };
  } catch {
    /* fall through to rejection */
  }
  if (verifyError instanceof ProviderError && verifyError.status === 401)
    return { ok: false, error: "Cloudflare rejected that token (401)." };
  return {
    ok: false,
    error:
      "Cloudflare couldn't verify that credential. For an API token grant Zone:Read + DNS:Edit (+ Cache Purge for /purge); OAuth logins need the same zone scopes.",
  };
}

export interface ZoneSummary {
  id: string;
  name: string;
  status: string;
  paused: boolean;
}

export async function listZones(token: string): Promise<ZoneSummary[]> {
  const zones = await cf(token, `${API}/zones?per_page=50`);
  return (zones as any[]).map((z) => ({ id: z.id, name: z.name, status: z.status, paused: z.paused }));
}

export async function getZone(token: string, nameOrId: string): Promise<ZoneSummary> {
  const isId = /^[0-9a-f]{32}$/i.test(nameOrId);
  const z = await cf(token, isId ? `${API}/zones/${encodeURIComponent(nameOrId)}` : `${API}/zones?name=${encodeURIComponent(nameOrId)}`);
  const zone = Array.isArray(z) ? z[0] : z;
  if (!zone) throw new ProviderError(`Zone "${nameOrId}" not found on this account.`);
  return { id: zone.id, name: zone.name, status: zone.status, paused: zone.paused };
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  ttl: number;
}

export const DNS_TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA"] as const;

/**
 * Resolve a user-typed record id (full or prefix) against a zone's records.
 * An exact id always wins; a prefix matching several records is ambiguous
 * and must never silently pick the first.
 */
export function matchDnsRecords(
  records: DnsRecord[],
  idOrPrefix: string
): { kind: "none" | "one" | "many"; matches: DnsRecord[] } {
  const needle = String(idOrPrefix ?? "").trim().toLowerCase();
  if (!needle) return { kind: "none", matches: [] };
  const exact = records.filter((r) => r.id.toLowerCase() === needle);
  if (exact.length === 1) return { kind: "one", matches: exact };
  const matches = records.filter((r) => r.id.toLowerCase().startsWith(needle));
  if (matches.length === 0) return { kind: "none", matches: [] };
  if (matches.length === 1) return { kind: "one", matches };
  return { kind: "many", matches };
}

export async function listDns(token: string, zone: string): Promise<DnsRecord[]> {
  const z = await getZone(token, zone);
  const records: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const data = await pfetch(`${API}/zones/${encodeURIComponent(z.id)}/dns_records?per_page=100&page=${page}`, token);
    if (data?.success === false) throw new ProviderError("Cloudflare DNS list failed.");
    const batch = data?.result ?? [];
    records.push(...batch);
    const totalPages = data?.result_info?.total_pages ?? 1;
    if (page >= totalPages || batch.length === 0) break;
  }
  return records.map((r) => ({
    id: r.id,
    type: r.type,
    name: r.name,
    content: r.content,
    proxied: r.proxied,
    ttl: r.ttl,
  }));
}

/** MX content typed as "10 mail.example.com" splits into priority + host. */
function dnsBody(type: string, name: string, content: string, proxied: boolean): Record<string, unknown> {
  const upper = type.toUpperCase();
  const body: Record<string, unknown> = { type: upper, name, content, ttl: 1, proxied };
  if (upper === "MX") {
    const m = content.trim().match(/^(\d{1,5})\s+(\S+)$/);
    if (m) {
      body.priority = Number(m[1]);
      body.content = m[2];
    }
  }
  return body;
}

export async function addDns(
  token: string,
  zone: string,
  type: string,
  name: string,
  content: string,
  proxied = false
): Promise<DnsRecord> {
  if (!DNS_TYPES.includes(type.toUpperCase() as (typeof DNS_TYPES)[number]))
    throw new ProviderError(`Unsupported DNS record type "${type}". Supported: ${DNS_TYPES.join(", ")}.`);
  const z = await getZone(token, zone);
  const r = await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/dns_records`, {
    method: "POST",
    body: dnsBody(type, name, content, proxied),
  });
  return { id: r.id, type: r.type, name: r.name, content: r.content, proxied: r.proxied, ttl: r.ttl };
}

export async function updateDns(
  token: string,
  zone: string,
  recordId: string,
  patch: { type?: string; name?: string; content?: string; proxied?: boolean }
): Promise<DnsRecord> {
  const z = await getZone(token, zone);
  const body =
    patch.type && patch.name && patch.content !== undefined
      ? dnsBody(patch.type, patch.name, patch.content, patch.proxied ?? false)
      : {
          type: patch.type?.toUpperCase(),
          name: patch.name,
          content: patch.content,
          proxied: patch.proxied,
          ttl: 1,
        };
  const r = await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/dns_records/${encodeURIComponent(recordId)}`, {
    method: "PATCH",
    body,
  });
  return { id: r.id, type: r.type, name: r.name, content: r.content, proxied: r.proxied, ttl: r.ttl };
}

export async function deleteDns(token: string, zone: string, recordId: string): Promise<void> {
  const z = await getZone(token, zone);
  await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/dns_records/${encodeURIComponent(recordId)}`, { method: "DELETE" });
}

export async function purgeCache(token: string, zone: string): Promise<void> {
  const z = await getZone(token, zone);
  await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/purge_cache`, {
    method: "POST",
    body: { purge_everything: true },
  });
}

export async function zoneSettings(token: string, zone: string) {
  // Accept a zone name as well as an id (callers pass both).
  const z = await getZone(token, zone);
  const settings = await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/settings`);
  const pick = ["ssl", "always_use_https", "min_tls_version", "brotli", "http2", "http3", "automatic_https_rewrites"];
  return (settings as any[])
    .filter((s) => pick.includes(s.id))
    .map((s) => ({ id: s.id, value: typeof s.value === "object" ? JSON.stringify(s.value) : String(s.value) }));
}

/** Public DNS resolution check (Cloudflare DoH — no token needed). */
export async function dnsCheck(name: string, type = "A"): Promise<{ name: string; type: string; answers: string[] }> {
  const res = await fetch(
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,
    { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(10000) }
  );
  if (!res.ok) throw new ProviderError(`DNS lookup failed (${res.status}).`);
  const data = await res.json();
  return {
    name,
    type,
    answers: (data.Answer ?? []).map((a: any) => `${a.data} (TTL ${a.TTL})`),
  };
}
