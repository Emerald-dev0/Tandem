/**
 * Vercel provider — projects, deployments, env vars, domains, events.
 * API: https://vercel.com/docs/rest-api
 *
 * Team scope is per connected account: the chosen team lives on the
 * account record (teamId/teamSlug in the multi-account store) and is
 * passed to every call as a VercelScope. There is NO instance-wide team
 * fallback — a scope without a team means that account's personal scope,
 * so accounts can never bleed into each other's teams.
 */

import { pfetch, ProviderError, redactSecrets, mapError } from "./http.js";
import type { ValidationResult } from "./index.js";

const API = "https://api.vercel.com";

/**
 * teamId: string = that team, null/absent = the account's personal scope.
 * Callers build this from the active account's stored teamId.
 */
export interface VercelScope {
  teamId?: string | null;
}

function resolveTeamId(scope?: VercelScope): string | null {
  return scope?.teamId ?? null;
}

function teamSep(base: string, scope?: VercelScope): string {
  const teamId = resolveTeamId(scope);
  if (!teamId) return base;
  return `${base}${base.includes("?") ? "&" : "?"}teamId=${encodeURIComponent(teamId)}`;
}

/**
 * Legacy helper kept for existing callers. There is no global team any
 * more, so this is always empty; new code passes a VercelScope built
 * from the active account's teamId.
 */
export function teamQuery(): string {
  return "";
}

// ── Legacy team-in-identity encoding ───────────────────────────────
// Older connections encoded the team in the identity string:
//   "@daniel [team:team_abc123]"  or  "@daniel [team:personal]"
// The multi-account store now keeps teamId/teamSlug on the account
// record. These helpers remain so legacy rows can be read (and migrated
// onto the account record by /vercel-team) and older callers keep
// compiling; new code must not write the suffix.

const TEAM_SUFFIX = /\s*\[team:([^\]]*)\]\s*$/;

export function encodeVercelIdentity(display: string, teamId: string | null): string {
  const base = String(display || "your Vercel account").replace(TEAM_SUFFIX, "").trim();
  return `${base} [team:${teamId ?? "personal"}]`;
}

export function parseVercelIdentity(identity?: string): {
  display: string;
  /** string = team id, null = personal, undefined = never chosen (env fallback). */
  teamId: string | null | undefined;
} {
  const raw = String(identity ?? "").trim();
  const m = raw.match(TEAM_SUFFIX);
  if (!m) return { display: raw, teamId: undefined };
  const value = m[1].trim();
  return {
    display: raw.replace(TEAM_SUFFIX, "").trim(),
    teamId: !value || value === "personal" ? null : value,
  };
}

/**
 * Scope from a legacy identity suffix. Prefer the account record's
 * teamId; this only covers rows written before per-account teams.
 */
export function vercelScopeFromIdentity(identity?: string): VercelScope {
  const { teamId } = parseVercelIdentity(identity);
  return teamId === undefined ? {} : { teamId };
}

/** Scope for a connected account: its stored team, else personal. */
export function vercelScopeFromAccount(account?: {
  teamId?: string;
  identity?: string;
}): VercelScope {
  if (account?.teamId) return { teamId: account.teamId };
  // Legacy row: team only in the identity suffix. Honour it until
  // /vercel-team migrates it onto the account record.
  return vercelScopeFromIdentity(account?.identity);
}

export async function validateVercel(token: string): Promise<ValidationResult> {
  try {
    const data = await pfetch(`${API}/v2/user`, token);
    const u = data?.user ?? data;
    return { ok: true, identity: u?.username ? `@${u.username}` : (u?.email ?? "your Vercel account") };
  } catch (err) {
    if (err instanceof ProviderError && (err.status === 401 || err.status === 403))
      return { ok: false, error: "Vercel rejected that token. Check it hasn't expired." };
    throw err;
  }
}

export interface TeamSummary {
  id: string;
  slug: string;
  name?: string;
}

/** Teams the token can act on — used to validate a /vercel-team choice. */
export async function listTeams(token: string): Promise<TeamSummary[]> {
  const data = await pfetch(`${API}/v2/teams`, token);
  const rows = Array.isArray(data) ? data : (data.teams ?? []);
  return rows.map((t: any) => ({ id: t.id, slug: t.slug ?? t.id, name: t.name ?? undefined }));
}

export interface ProjectSummary {
  id: string;
  name: string;
  framework?: string;
  updatedAt?: number;
}

export async function listProjects(token: string, limit = 25, scope?: VercelScope): Promise<ProjectSummary[]> {
  const data = await pfetch(teamSep(`${API}/v9/projects?limit=${limit}`, scope), token);
  return (data.projects ?? []).map((p: any) => ({
    id: p.id,
    name: p.name,
    framework: p.framework ?? undefined,
    updatedAt: p.updatedAt ?? undefined,
  }));
}

export async function createProject(
  token: string,
  name: string,
  gitRepo?: string,
  scope?: VercelScope
): Promise<ProjectSummary> {
  const body: Record<string, unknown> = { name, framework: null };
  if (gitRepo) {
    body.gitRepository = { type: "github", repo: gitRepo };
  }
  const p = await pfetch(teamSep(`${API}/v9/projects`, scope), token, { method: "POST", body });
  return { id: p.id, name: p.name, framework: p.framework ?? undefined };
}

export async function getProject(token: string, idOrName: string, scope?: VercelScope) {
  const p = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(idOrName)}`, scope), token);
  return {
    id: p.id,
    name: p.name,
    framework: p.framework ?? undefined,
    latestDeployments: (p.latestDeployments ?? []).slice(0, 3).map((d: any) => ({
      id: d.id,
      url: d.url,
      state: d.readyState,
      createdAt: d.createdAt,
    })),
    gitRepo: p.link?.repo ?? undefined,
  };
}

export interface DeploySummary {
  id: string;
  url: string;
  state: string;
  target?: string;
  createdAt?: number;
}

export type DeployTarget = "production" | "preview";

/**
 * Create a deployment from the project's connected git repo.
 * Preview = no target in the API body (Vercel's preview semantics);
 * it never touches the production alias.
 */
export async function deploy(
  token: string,
  project: string,
  ref = "main",
  scope?: VercelScope,
  target: DeployTarget = "production"
): Promise<DeploySummary> {
  const p = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}`, scope), token);
  const repoId = p.link?.repoId;
  const repoName = p.link?.repo;
  if (!repoId && !repoName) {
    throw new ProviderError(
      `Project "${project}" has no Git repository connected.`,
      undefined,
      "Connect a GitHub repo in the Vercel dashboard, or use /create-project with a repo."
    );
  }
  const d = await pfetch(teamSep(`${API}/v13/deployments`, scope), token, {
    method: "POST",
    body: {
      name: p.name,
      project: p.id,
      ...(target === "production" ? { target: "production" } : {}),
      gitSource: { type: "github", repoId, repo: repoName, ref },
      meta: { action: "tandem-deploy" },
    },
  });
  return { id: d.id, url: d.url, state: d.readyState ?? "QUEUED", target: d.target ?? target, createdAt: d.createdAt };
}

/** Roll back / promote an existing deployment. */
export async function restoreDeployment(
  token: string,
  deploymentId: string,
  scope?: VercelScope
): Promise<DeploySummary> {
  const d = await pfetch(teamSep(`${API}/v13/deployments/${encodeURIComponent(deploymentId)}/restore`, scope), token, {
    method: "POST",
    body: {},
  });
  return { id: d.id, url: d.url, state: d.readyState ?? "QUEUED", createdAt: d.createdAt };
}

export async function listDeployments(
  token: string,
  project?: string,
  limit = 15,
  scope?: VercelScope
): Promise<DeploySummary[]> {
  let url = teamSep(`${API}/v6/deployments?limit=${limit}`, scope);
  if (project) {
    const p = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}`, scope), token);
    url = teamSep(`${API}/v6/deployments?limit=${limit}&projectId=${encodeURIComponent(p.id)}`, scope);
  }
  const data = await pfetch(url, token);
  return (data.deployments ?? []).map((d: any) => ({
    id: d.uid ?? d.id,
    url: d.url,
    state: d.state ?? d.readyState,
    target: d.target ?? undefined,
    createdAt: d.createdAt ?? undefined,
  }));
}

export async function getDeployment(token: string, idOrUrl: string, scope?: VercelScope) {
  const d = await pfetch(teamSep(`${API}/v13/deployments/${encodeURIComponent(idOrUrl)}`, scope), token);
  return {
    id: d.id ?? d.uid,
    url: d.url,
    state: d.readyState ?? d.state,
    target: d.target ?? undefined,
    createdAt: d.createdAt ?? undefined,
    meta: d.meta ?? {},
    errorMessage: d.errorMessage ?? undefined,
    projectId: d.projectId ?? d.project?.id ?? undefined,
    aliases: Array.isArray(d.alias) ? d.alias : [],
  };
}

export interface EnvVarSummary {
  id: string;
  key: string;
  target: string[];
  type?: string;
}

export async function listEnv(token: string, project: string, scope?: VercelScope): Promise<EnvVarSummary[]> {
  const data = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/env`, scope), token);
  return (data.envs ?? []).map((e: any) => ({
    id: e.id,
    key: e.key,
    target: Array.isArray(e.target) ? e.target : e.target ? [e.target] : [],
    type: e.type,
  }));
}

export async function setEnv(
  token: string,
  project: string,
  key: string,
  value: string,
  target: string[] = ["production"],
  scope?: VercelScope
) {
  await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/env`, scope), token, {
    method: "POST",
    body: { key, value, target, type: "encrypted" },
  });
  return { key, target };
}

export async function removeEnv(token: string, project: string, envId: string, scope?: VercelScope) {
  await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/env/${encodeURIComponent(envId)}`, scope), token, {
    method: "DELETE",
  });
  return { removed: envId };
}

export interface ProjectDomainSummary {
  name: string;
  verified: boolean;
  primary: boolean;
  redirect?: string;
  gitBranch?: string;
}

export async function listDomains(
  token: string,
  project: string,
  scope?: VercelScope
): Promise<ProjectDomainSummary[]> {
  const data = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/domains`, scope), token);
  return (data.domains ?? []).map((d: any) => ({
    name: d.name,
    verified: d.verified,
    primary: d.primary ?? false,
    redirect: d.redirect ?? undefined,
    gitBranch: d.gitBranch ?? undefined,
  }));
}

export async function addDomain(token: string, project: string, domain: string, scope?: VercelScope) {
  const d = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/domains`, scope), token, {
    method: "POST",
    body: { name: domain },
  });
  return { name: d.name, verified: d.verified };
}

/** Recent build/runtime events — best-effort "logs" view. */
export async function deploymentEvents(token: string, deploymentId: string, scope?: VercelScope) {
  const data = await pfetch(
    teamSep(`${API}/v2/deployments/${encodeURIComponent(deploymentId)}/events?limit=15&direction=backward`, scope),
    token
  );
  const rows = Array.isArray(data) ? data : (data.events ?? []);
  return rows.map((e: any) => ({
    type: e.type ?? e.name,
    text: e.payload?.text ?? e.payload?.message ?? JSON.stringify(e.payload ?? {}).slice(0, 120),
    created: e.created,
  }));
}

// ── Website-parity operations ──────────────────────────────────────

export async function deleteProject(token: string, nameOrId: string, scope?: VercelScope) {
  await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(nameOrId)}`, scope), token, { method: "DELETE" });
  return true;
}

export async function cancelDeployment(token: string, id: string, scope?: VercelScope) {
  await pfetch(teamSep(`${API}/v13/deployments/${encodeURIComponent(id)}/cancel`, scope), token, {
    method: "POST",
    body: {},
  });
  return true;
}

export async function promoteDeployment(token: string, id: string, alias: string, scope?: VercelScope) {
  const data = await pfetch(teamSep(`${API}/v2/deployments/${encodeURIComponent(id)}/aliases`, scope), token, {
    method: "POST",
    body: { alias },
  });
  return { alias: data.alias ?? alias };
}

export async function removeDomain(token: string, project: string, domain: string, scope?: VercelScope) {
  await pfetch(
    teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}`, scope),
    token,
    { method: "DELETE" }
  );
  return true;
}

export async function updateEnv(token: string, project: string, envId: string, value: string, scope?: VercelScope) {
  const data = await pfetch(
    teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/env/${encodeURIComponent(envId)}`, scope),
    token,
    { method: "PATCH", body: { value } }
  );
  return { id: data.id ?? envId, key: data.key };
}

// ── Settings, protection, aliases, domain status, logs, rollback ───

export interface ProjectSettings {
  id: string;
  name: string;
  framework?: string;
  rootDirectory?: string;
  buildCommand?: string;
  devCommand?: string;
  installCommand?: string;
  outputDirectory?: string;
  nodeVersion?: string;
  serverlessFunctionRegion?: string;
  gitRepo?: string;
  gitBranch?: string;
  /** Deployment protection as reported by the project record. */
  protection: {
    sso: string; // e.g. "all" | "preview" | "off" | "unknown"
    password: boolean | "unknown";
    trustedIps: boolean | "unknown";
  };
}

function protectionOf(p: any): ProjectSettings["protection"] {
  const sso = p?.ssoProtection;
  return {
    sso:
      sso && typeof sso === "object"
        ? String(sso.deploymentType ?? "on")
        : sso === null
          ? "off"
          : "unknown",
    password:
      p?.passwordProtection && typeof p.passwordProtection === "object"
        ? true
        : p?.passwordProtection === null
          ? false
          : "unknown",
    trustedIps:
      p?.trustedIps && typeof p.trustedIps === "object"
        ? true
        : p?.trustedIps === null
          ? false
          : "unknown",
  };
}

/** Read-only project settings + deployment-protection status. */
export async function getProjectSettings(
  token: string,
  idOrName: string,
  scope?: VercelScope
): Promise<ProjectSettings> {
  const p = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(idOrName)}`, scope), token);
  return {
    id: p.id,
    name: p.name,
    framework: p.framework ?? undefined,
    rootDirectory: p.rootDirectory ?? undefined,
    buildCommand: p.buildCommand ?? undefined,
    devCommand: p.devCommand ?? undefined,
    installCommand: p.installCommand ?? undefined,
    outputDirectory: p.outputDirectory ?? undefined,
    nodeVersion: p.nodeVersion ?? undefined,
    serverlessFunctionRegion: p.serverlessFunctionRegion ?? undefined,
    gitRepo: p.link?.repo ?? undefined,
    gitBranch: p.link?.productionBranch ?? undefined,
    protection: protectionOf(p),
  };
}

export interface DomainStatus {
  name: string;
  verified: boolean;
  primary?: boolean;
  redirect?: string;
  gitBranch?: string;
  /** DNS records Vercel wants added to verify ownership, when pending. */
  verification: { type: string; domain: string; value: string; reason?: string }[];
}

/** Verification status for one project domain, incl. pending DNS proof. */
export async function getDomainStatus(
  token: string,
  project: string,
  domain: string,
  scope?: VercelScope
): Promise<DomainStatus> {
  const d = await pfetch(
    teamSep(
      `${API}/v9/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}`,
      scope
    ),
    token
  );
  return {
    name: d.name,
    verified: Boolean(d.verified),
    primary: d.primary ?? undefined,
    redirect: d.redirect ?? undefined,
    gitBranch: d.gitBranch ?? undefined,
    verification: (Array.isArray(d.verification) ? d.verification : []).map((v: any) => ({
      type: String(v.type ?? "TXT"),
      domain: String(v.domain ?? ""),
      value: String(v.value ?? ""),
      reason: v.reason ? String(v.reason) : undefined,
    })),
  };
}

/** Ask Vercel to re-check domain verification now. */
export async function verifyDomain(
  token: string,
  project: string,
  domain: string,
  scope?: VercelScope
): Promise<DomainStatus> {
  await pfetch(
    teamSep(
      `${API}/v9/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}/verify`,
      scope
    ),
    token,
    { method: "POST", body: {} }
  );
  return getDomainStatus(token, project, domain, scope);
}

export interface AliasSummary {
  alias: string;
  deploymentId?: string;
  projectId?: string;
  createdAt?: number;
}

/** Aliases for a project (or the whole scope when no project given). */
export async function listAliases(
  token: string,
  project?: string,
  scope?: VercelScope,
  limit = 50
): Promise<AliasSummary[]> {
  let url = `${API}/v4/aliases?limit=${limit}`;
  if (project) {
    const p = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}`, scope), token);
    url += `&projectId=${encodeURIComponent(p.id)}`;
  }
  const data = await pfetch(teamSep(url, scope), token);
  const rows = Array.isArray(data) ? data : (data.aliases ?? []);
  return rows.map((a: any) => ({
    alias: a.alias,
    deploymentId: a.deploymentId ?? a.deployment?.id ?? undefined,
    projectId: a.projectId ?? undefined,
    createdAt: a.created ?? a.createdAt ?? undefined,
  }));
}

export interface RuntimeLogLine {
  timestamp?: number;
  level?: string;
  source?: string;
  message: string;
}

/**
 * Runtime logs for a deployment. The endpoint answers a JSON array on
 * most plans; some responses are newline-delimited JSON. Throws
 * ProviderError (404/403) when the plan/token can't read them — callers
 * fall back to build events and label them honestly.
 */
export async function deploymentRuntimeLogs(
  token: string,
  deploymentId: string,
  scope?: VercelScope,
  limit = 50
): Promise<RuntimeLogLine[]> {
  const res = await pfetch(
    teamSep(
      `${API}/v1/deployments/${encodeURIComponent(deploymentId)}/runtime-logs?limit=${limit}`,
      scope
    ),
    token,
    { raw: true }
  );
  const text = (await res.text()).slice(0, 500_000);
  if (!res.ok) {
    let data: any = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text.slice(0, 200) };
    }
    throw mapError(res.status, data, `${API}/v1/deployments/runtime-logs`);
  }
  const toLine = (row: any): RuntimeLogLine => ({
    timestamp: row?.timestamp ?? row?.created ?? undefined,
    level: row?.level ?? undefined,
    source: row?.source ?? undefined,
    message: redactSecrets(String(row?.message ?? row?.text ?? "")).slice(0, 300),
  });
  try {
    const data = JSON.parse(text);
    const rows = Array.isArray(data) ? data : (data.logs ?? data.events ?? []);
    return rows.map(toLine).filter((l: RuntimeLogLine) => l.message);
  } catch {
    // NDJSON fallback.
    return text
      .split("\n")
      .filter(Boolean)
      .map((line: string): RuntimeLogLine => {
        try {
          return toLine(JSON.parse(line));
        } catch {
          return { message: redactSecrets(line).slice(0, 300) };
        }
      })
      .filter((l: RuntimeLogLine) => l.message);
  }
}

/**
 * Rollback candidates: READY production deployments, newest first.
 * [0] is treated as current production, [1] as the rollback target.
 */
export async function listProductionDeployments(
  token: string,
  project: string,
  scope?: VercelScope,
  limit = 10
): Promise<DeploySummary[]> {
  const all = await listDeployments(token, project, 50, scope);
  return all
    .filter((d) => d.target === "production" && String(d.state).toUpperCase() === "READY")
    .slice(0, limit);
}
