/**
 * Cloudflare provider — zones, DNS records, cache purge, zone settings.
 * API: https://developers.cloudflare.com/api/
 */

import { pfetch, ProviderError, redactSecrets } from "./http.js";
import type { ValidationResult } from "./index.js";

const API = "https://api.cloudflare.com/client/v4";

async function cf(token: string, url: string, opts: Parameters<typeof pfetch>[2] = {}) {
  const data = await pfetch(url, token, opts);
  if (data && data.success === false) {
    const msg = redactSecrets((data.errors ?? []).map((e: any) => e.message).join("; ") || "unknown error");
    throw new ProviderError(`Cloudflare said: ${msg.slice(0, 300)}`);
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
  const pick = ["ssl", "always_use_https", "min_tls_version", "brotli", "http2", "http3", "automatic_https_rewrites", "security_level"];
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

// ── Accounts, Workers, Pages, R2, KV, D1, security level, analytics ─

export interface CfAccount {
  id: string;
  name: string;
}

export async function listAccounts(token: string): Promise<CfAccount[]> {
  const accounts = await cf(token, `${API}/accounts?per_page=50`);
  return (accounts as any[]).map((a) => ({ id: a.id, name: a.name ?? a.id }));
}

/**
 * Resolve which Cloudflare account account-scoped calls act on: the
 * explicitly named one, else the first the token can see. The chosen
 * account is always reported back so commands can label it; when the
 * token sees several, callers say so instead of silently picking.
 */
export async function resolveAccount(
  token: string,
  accountId?: string
): Promise<{ account: CfAccount; total: number }> {
  const accounts = await listAccounts(token);
  if (!accounts.length)
    throw new ProviderError(
      "This Cloudflare token can't see any account, so account-scoped commands (Workers, Pages, R2, KV, D1) can't run.",
      undefined,
      "Grant the token account-level read scopes (Workers Scripts:Read, Pages:Read, R2:Read, KV:Read, D1:Read) for the account you want."
    );
  if (accountId) {
    const found = accounts.find((a) => a.id === accountId);
    if (!found) throw new ProviderError(`Cloudflare account ${accountId} isn't visible to this token. See /cf-accounts.`);
    return { account: found, total: accounts.length };
  }
  return { account: accounts[0], total: accounts.length };
}

export interface WorkerSummary {
  id: string;
  modifiedOn?: string;
  usageModel?: string;
}

export async function listWorkers(token: string, accountId?: string) {
  const { account, total } = await resolveAccount(token, accountId);
  const scripts = await cf(token, `${API}/accounts/${encodeURIComponent(account.id)}/workers/scripts`);
  return {
    account,
    accountTotal: total,
    workers: (scripts as any[]).map((s) => ({
      id: s.id,
      modifiedOn: s.modified_on ?? undefined,
      usageModel: s.usage_model ?? undefined,
    })) as WorkerSummary[],
  };
}

export interface PagesSummary {
  name: string;
  subdomain?: string;
  productionBranch?: string;
  latestDeploymentStatus?: string;
  createdOn?: string;
}

export async function listPagesProjects(token: string, accountId?: string) {
  const { account, total } = await resolveAccount(token, accountId);
  const projects = await cf(token, `${API}/accounts/${encodeURIComponent(account.id)}/pages/projects?per_page=50`);
  return {
    account,
    accountTotal: total,
    projects: (projects as any[]).map((p) => ({
      name: p.name,
      subdomain: p.subdomain ?? undefined,
      productionBranch: p.production_branch ?? undefined,
      latestDeploymentStatus: p.latest_deployment?.latest_stage?.status ?? undefined,
      createdOn: p.created_on ?? undefined,
    })) as PagesSummary[],
  };
}

export interface R2BucketSummary {
  name: string;
  creationDate?: string;
  location?: string;
}

export async function listR2Buckets(token: string, accountId?: string) {
  const { account, total } = await resolveAccount(token, accountId);
  const result = await cf(token, `${API}/accounts/${encodeURIComponent(account.id)}/r2/buckets`);
  const buckets = Array.isArray(result) ? result : (result?.buckets ?? []);
  return {
    account,
    accountTotal: total,
    buckets: buckets.map((b: any) => ({
      name: b.name,
      creationDate: b.creation_date ?? undefined,
      location: b.location ?? undefined,
    })) as R2BucketSummary[],
  };
}

export interface KvNamespaceSummary {
  id: string;
  title: string;
}

export async function listKvNamespaces(token: string, accountId?: string) {
  const { account, total } = await resolveAccount(token, accountId);
  const namespaces = await cf(
    token,
    `${API}/accounts/${encodeURIComponent(account.id)}/storage/kv/namespaces?per_page=100`
  );
  return {
    account,
    accountTotal: total,
    namespaces: (namespaces as any[]).map((n) => ({ id: n.id, title: n.title })) as KvNamespaceSummary[],
  };
}

export interface D1Summary {
  uuid: string;
  name: string;
  createdAt?: string;
  version?: string;
}

export async function listD1Databases(token: string, accountId?: string) {
  const { account, total } = await resolveAccount(token, accountId);
  const databases = await cf(token, `${API}/accounts/${encodeURIComponent(account.id)}/d1/database?per_page=100`);
  return {
    account,
    accountTotal: total,
    databases: (databases as any[]).map((d) => ({
      uuid: d.uuid,
      name: d.name,
      createdAt: d.created_at ?? undefined,
      version: d.version ?? undefined,
    })) as D1Summary[],
  };
}

export const SECURITY_LEVELS = ["off", "essentially_off", "low", "medium", "high", "under_attack"] as const;
export type SecurityLevel = (typeof SECURITY_LEVELS)[number];

export async function getSecurityLevel(token: string, zone: string): Promise<{ zone: ZoneSummary; level: string }> {
  const z = await getZone(token, zone);
  const setting = await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/settings/security_level`);
  return { zone: z, level: String(setting?.value ?? "unknown") };
}

export async function setSecurityLevel(
  token: string,
  zone: string,
  level: SecurityLevel
): Promise<{ zone: ZoneSummary; level: string }> {
  if (!SECURITY_LEVELS.includes(level))
    throw new ProviderError(`Security level must be one of: ${SECURITY_LEVELS.join(", ")}.`);
  const z = await getZone(token, zone);
  const setting = await cf(token, `${API}/zones/${encodeURIComponent(z.id)}/settings/security_level`, {
    method: "PATCH",
    body: { value: level },
  });
  return { zone: z, level: String(setting?.value ?? level) };
}

export interface ZoneAnalytics {
  zone: ZoneSummary;
  days: number;
  requests: number;
  bytes: number;
  cachedRequests: number;
  threats: number;
  uniques: number;
}

/**
 * Zone traffic summary via the GraphQL Analytics API. Needs
 * Analytics:Read on the token; without it Cloudflare refuses and the
 * error says so honestly instead of showing zeroes.
 */
export async function zoneAnalytics(token: string, zone: string, days = 7): Promise<ZoneAnalytics> {
  const z = await getZone(token, zone);
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const until = new Date().toISOString().slice(0, 10);
  const query = `query TandemZoneAnalytics($zoneTag: String!, $since: Date!, $until: Date!) {
    viewer {
      zones(filter: { zoneTag: $zoneTag }) {
        httpRequests1dGroups(limit: 31, filter: { date_geq: $since, date_leq: $until }) {
          sum { requests bytes cachedRequests threats }
          uniq { uniques }
        }
      }
    }
  }`;
  const data = await pfetch(`${API}/graphql`, token, {
    method: "POST",
    body: { query, variables: { zoneTag: z.id, since, until } },
  });
  if (Array.isArray(data?.errors) && data.errors.length) {
    const msg = redactSecrets(data.errors.map((e: any) => e.message).join("; ")).slice(0, 300);
    throw new ProviderError(
      `Cloudflare analytics refused: ${msg}`,
      undefined,
      "The token likely lacks Analytics:Read for this zone. Add it (Account Analytics:Read) and reconnect."
    );
  }
  const groups = data?.data?.viewer?.zones?.[0]?.httpRequests1dGroups ?? [];
  const sum = (key: string) => groups.reduce((acc: number, g: any) => acc + Number(g?.sum?.[key] ?? 0), 0);
  return {
    zone: z,
    days,
    requests: sum("requests"),
    bytes: sum("bytes"),
    cachedRequests: sum("cachedRequests"),
    threats: sum("threats"),
    uniques: groups.reduce((acc: number, g: any) => acc + Number(g?.uniq?.uniques ?? 0), 0),
  };
}
