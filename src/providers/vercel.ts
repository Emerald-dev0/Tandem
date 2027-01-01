/**
 * Vercel provider — projects, deployments, env vars, domains, events.
 * API: https://vercel.com/docs/rest-api
 *
 * Team scope is per-user: the chosen team is encoded in the stored
 * connection identity (see encodeVercelIdentity) and passed to every call
 * as a VercelScope. Calls without a scope fall back to the instance-wide
 * VERCEL_TEAM_ID env var (legacy behaviour for workflows / bot intake).
 */

import { pfetch, ProviderError } from "./http.js";
import type { ValidationResult } from "./index.js";

const API = "https://api.vercel.com";

/**
 * teamId: string = that team, null = personal account (explicitly no team),
 * undefined/absent = fall back to VERCEL_TEAM_ID env, else personal.
 */
export interface VercelScope {
  teamId?: string | null;
}

function resolveTeamId(scope?: VercelScope): string | null {
  if (scope && "teamId" in scope) return scope.teamId ?? null;
  return process.env.VERCEL_TEAM_ID || null;
}

function teamSep(base: string, scope?: VercelScope): string {
  const teamId = resolveTeamId(scope);
  if (!teamId) return base;
  return `${base}${base.includes("?") ? "&" : "?"}teamId=${encodeURIComponent(teamId)}`;
}

/** Legacy helper kept for existing callers: env team as a query string. */
export function teamQuery(): string {
  return process.env.VERCEL_TEAM_ID ? `?teamId=${encodeURIComponent(process.env.VERCEL_TEAM_ID)}` : "";
}

// ── Per-user team, encoded in the connection identity ──────────────
// StoredConnection has no team field, so the identity string carries it:
//   "@daniel [team:team_abc123]"  or  "@daniel [team:personal]"
// No suffix = never chosen: env fallback applies. The suffix is visible in
// /connections, which is honest about which scope commands will use.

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

/** Scope for a stored connection identity, ready to pass to provider calls. */
export function vercelScopeFromIdentity(identity?: string): VercelScope {
  const { teamId } = parseVercelIdentity(identity);
  return teamId === undefined ? {} : { teamId };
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

/** Create a production deployment from the project's connected git repo. */
export async function deploy(
  token: string,
  project: string,
  ref = "main",
  scope?: VercelScope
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
      target: "production",
      gitSource: { type: "github", repoId, repo: repoName, ref },
      meta: { action: "tandem-deploy" },
    },
  });
  return { id: d.id, url: d.url, state: d.readyState ?? "QUEUED", target: "production", createdAt: d.createdAt };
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

export async function listDomains(token: string, project: string, scope?: VercelScope) {
  const data = await pfetch(teamSep(`${API}/v9/projects/${encodeURIComponent(project)}/domains`, scope), token);
  return (data.domains ?? []).map((d: any) => ({
    name: d.name,
    verified: d.verified,
    primary: d.primary ?? false,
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
