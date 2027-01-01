/**
 * Render provider — services, deploys, restarts.
 * API: https://render.com/docs/api
 * Render is key-based (no OAuth app for API access) — connections are PATs.
 */

import { pfetch, ProviderError, redactSecrets } from "./http.js";
import type { ValidationResult } from "./index.js";

const API = "https://api.render.com/v1";

/** Owners list shape varies: [{owner:{...}}] or {owners:[...]}. Normalise. */
function ownerRows(data: any): any[] {
  const rows = Array.isArray(data) ? data : (data?.owners ?? []);
  return (rows as any[]).map((entry) => entry?.owner ?? entry).filter(Boolean);
}

export async function validateRender(token: string): Promise<ValidationResult> {
  try {
    const data = await pfetch(`${API}/owners`, token);
    const owner = ownerRows(data)[0];
    if (!owner?.id)
      return {
        ok: false,
        error: "Render accepted the key but returned no owner/workspace for it, so Tandem can't act on it. Check the key's workspace.",
      };
    return { ok: true, identity: owner.email ?? owner.name ?? "your Render account" };
  } catch (err) {
    if (err instanceof ProviderError && err.status === 401)
      return { ok: false, error: "Render rejected that API key. Check it and try again." };
    throw err;
  }
}

export interface ServiceSummary {
  id: string;
  name: string;
  type: string;
  status?: string;
  url?: string;
  repo?: string;
  branch?: string;
  plan?: string;
  env?: string;
  region?: string;
  numInstances?: number;
  suspended?: boolean;
}

function mapService(s: any): ServiceSummary {
  return {
    id: s.id,
    name: s.name,
    type: s.type ?? "web_service",
    status: s.serviceDetails?.status ?? s.status ?? undefined,
    url: s.serviceDetails?.url ?? s.url ?? undefined,
    repo: s.repo ?? undefined,
    branch: s.branch ?? undefined,
    plan: s.serviceDetails?.plan ?? undefined,
    env: s.serviceDetails?.env ?? undefined,
    region: s.serviceDetails?.region ?? undefined,
    numInstances: s.serviceDetails?.numInstances ?? undefined,
    suspended: s.suspended === "suspended" ? true : s.suspended === "not_suspended" ? false : undefined,
  };
}

export async function listServices(token: string, limit = 50): Promise<ServiceSummary[]> {
  const data = await pfetch(`${API}/services?limit=${limit}`, token);
  const rows = Array.isArray(data) ? data : (data.services ?? []);
  return rows.map((entry: any) => mapService(entry.service ?? entry));
}

export async function getService(token: string, id: string): Promise<ServiceSummary & { deploys?: unknown[] }> {
  const data = await pfetch(`${API}/services/${encodeURIComponent(id)}`, token);
  return mapService(data.service ?? data);
}

export async function createService(
  token: string,
  opts: {
    name: string;
    repo: string; // https://github.com/owner/name
    branch?: string;
    type?: "web_service" | "worker" | "cron";
    ownerId?: string;
  }
): Promise<ServiceSummary> {
  let ownerId = opts.ownerId;
  if (!ownerId) {
    const data = await pfetch(`${API}/owners`, token);
    ownerId = ownerRows(data)[0]?.id;
    if (!ownerId) throw new ProviderError("Couldn't determine your Render owner id.");
  }
  const data = await pfetch(`${API}/services`, token, {
    method: "POST",
    body: {
      type: opts.type ?? "web_service",
      name: opts.name,
      ownerId,
      repo: opts.repo,
      branch: opts.branch ?? "main",
      autoDeploy: "yes",
      // starter is a PAID plan — callers must warn before confirming.
      serviceDetails: { env: "node", plan: "starter" },
    },
  });
  return mapService(data.service ?? data);
}

export async function restartService(token: string, id: string): Promise<{ restarted: boolean }> {
  await pfetch(`${API}/services/${encodeURIComponent(id)}/restart`, token, { method: "POST", body: {} });
  return { restarted: true };
}

export interface DeploySummary {
  id: string;
  status: string;
  finishedAt?: string;
  commit?: string;
}

export async function listDeploys(token: string, serviceId: string): Promise<DeploySummary[]> {
  const data = await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/deploys?limit=8`, token);
  const rows = Array.isArray(data) ? data : (data.deploys ?? []);
  return rows.map((entry: any) => {
    const d = entry.deploy ?? entry;
    return {
      id: d.id,
      status: d.status,
      finishedAt: d.finishedAt ?? undefined,
      commit: d.commit?.id ? String(d.commit.id).slice(0, 7) : d.commitId ? String(d.commitId).slice(0, 7) : undefined,
    };
  });
}

export async function serviceStatus(token: string, id: string) {
  const svc = await getService(token, id);
  const deploys = await listDeploys(token, id).catch(() => []);
  return {
    ...svc,
    latestDeploy: deploys[0] ?? null,
  };
}

// ── Deploys, logs, env vars, scale, domains, lifecycle ─────────────

export async function getOwnerId(token: string): Promise<string> {
  const data = await pfetch(`${API}/owners`, token);
  const ownerId = ownerRows(data)[0]?.id;
  if (!ownerId) throw new ProviderError("Couldn't determine your Render owner id.");
  return String(ownerId);
}

/** Trigger a deploy of the service's connected repo/branch. */
export async function triggerDeploy(
  token: string,
  serviceId: string,
  opts: { clearCache?: boolean } = {}
): Promise<DeploySummary> {
  const data = await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/deploys`, token, {
    method: "POST",
    body: { clearCache: opts.clearCache ? "clear" : "do_not_clear" },
  });
  const d = data.deploy ?? data;
  return {
    id: d.id,
    status: d.status ?? "queued",
    finishedAt: d.finishedAt ?? undefined,
    commit: d.commit?.id ? String(d.commit.id).slice(0, 7) : undefined,
  };
}

export interface LogLine {
  timestamp?: string;
  message: string;
}

/** Recent service logs (newest last). Messages are secret-redacted. */
export async function serviceLogs(token: string, serviceId: string, limit = 40): Promise<LogLine[]> {
  const ownerId = await getOwnerId(token);
  const data = await pfetch(
    `${API}/logs?ownerId=${encodeURIComponent(ownerId)}&resource=${encodeURIComponent(serviceId)}&limit=${limit}&direction=backward`,
    token
  );
  const rows = Array.isArray(data) ? data : (data.logs ?? []);
  return rows
    .map((entry: any) => {
      const log = entry.log ?? entry;
      return {
        timestamp: log.timestamp ?? undefined,
        message: redactSecrets(String(log.message ?? "")).slice(0, 300),
      };
    })
    .filter((l: LogLine) => l.message)
    .reverse();
}

export interface EnvVarSummary {
  key: string;
  /** Render returns values; Tandem never surfaces them. Presence only. */
  hasValue: boolean;
}

/** Env var keys for a service. Values are dropped here, never returned. */
export async function listEnvVars(token: string, serviceId: string): Promise<EnvVarSummary[]> {
  const data = await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/env-vars?limit=100`, token);
  const rows = Array.isArray(data) ? data : (data.envVars ?? []);
  return rows.map((entry: any) => {
    const v = entry.envVar ?? entry;
    return { key: String(v.key), hasValue: Boolean(v.value) };
  });
}

export async function setEnvVar(token: string, serviceId: string, key: string, value: string) {
  await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`, token, {
    method: "PUT",
    body: { value },
  });
  return { key };
}

export async function deleteEnvVar(token: string, serviceId: string, key: string) {
  await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`, token, {
    method: "DELETE",
  });
  return { key };
}

/** Scale instance count. Billing scales with instances — confirm first. */
export async function scaleService(token: string, serviceId: string, numInstances: number) {
  if (!Number.isInteger(numInstances) || numInstances < 1 || numInstances > 50)
    throw new ProviderError("Instance count must be a whole number between 1 and 50.");
  const data = await pfetch(`${API}/services/${encodeURIComponent(serviceId)}`, token, {
    method: "PATCH",
    body: { serviceDetails: { numInstances } },
  });
  const svc = mapService(data.service ?? data);
  return { ...svc, numInstances: (data.service ?? data)?.serviceDetails?.numInstances ?? numInstances };
}

export interface CustomDomainSummary {
  id: string;
  name: string;
  verificationStatus?: string;
  redirectForName?: string;
}

export async function listCustomDomains(token: string, serviceId: string): Promise<CustomDomainSummary[]> {
  const data = await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/custom-domains?limit=50`, token);
  const rows = Array.isArray(data) ? data : (data.customDomains ?? []);
  return rows.map((entry: any) => {
    const d = entry.customDomain ?? entry;
    return {
      id: d.id,
      name: d.name,
      verificationStatus: d.verificationStatus ?? undefined,
      redirectForName: d.redirectForName ?? undefined,
    };
  });
}

export async function addCustomDomain(
  token: string,
  serviceId: string,
  name: string
): Promise<CustomDomainSummary> {
  const data = await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/custom-domains`, token, {
    method: "POST",
    body: { name },
  });
  const d = data.customDomain ?? data;
  return { id: d.id, name: d.name ?? name, verificationStatus: d.verificationStatus ?? undefined };
}

export async function deleteCustomDomain(token: string, serviceId: string, domainId: string) {
  await pfetch(
    `${API}/services/${encodeURIComponent(serviceId)}/custom-domains/${encodeURIComponent(domainId)}`,
    token,
    { method: "DELETE" }
  );
  return true;
}

export async function suspendService(token: string, serviceId: string) {
  await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/suspend`, token, { method: "POST", body: {} });
  return true;
}

export async function resumeService(token: string, serviceId: string) {
  await pfetch(`${API}/services/${encodeURIComponent(serviceId)}/resume`, token, { method: "POST", body: {} });
  return true;
}

/** Permanent. Callers must type-to-confirm before this. */
export async function deleteService(token: string, serviceId: string) {
  await pfetch(`${API}/services/${encodeURIComponent(serviceId)}`, token, { method: "DELETE" });
  return true;
}
