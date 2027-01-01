/**
 * GitHub provider — repos, files, branches, PRs, issues, releases,
 * Actions, collaborators, webhooks.
 *
 * Three auth shapes, all stored in the vault:
 *  - pat:         a PAT/OAuth token string
 *  - oauth:       same as pat (issued via the OAuth login flow)
 *  - app_install: JSON {installationId, userToken?} — the GitHub App
 *                 "install Tandem on your account" flow. Repo-scoped calls
 *                 mint short-lived installation tokens (RS256 JWT) on
 *                 demand; user-context calls (/user, /user/repos,
 *                 star/unstar/fork, search) use the stored userToken,
 *                 because an installation token is not the user. Without a
 *                 userToken those commands fail honestly (reconnect with
 *                 user authorization, or OAuth/PAT) instead of silently
 *                 calling the API as the installation.
 */

import { createSign } from "node:crypto";
import { config } from "../config.js";
import { pfetch, ProviderError, parseRepo, positiveId, mapError, redactSecrets } from "./http.js";
import type { ValidationResult } from "./index.js";

export interface GithubConn {
  authType: "pat" | "oauth" | "app_install";
  /** Decrypted secret: token string, or JSON for app_install. */
  token: string;
}

const API = "https://api.github.com";

// ── GitHub App installation tokens ──────────────────────────────────

function signAppJwt(): string {
  const { appId, privateKey } = config.oauth.githubApp;
  if (!appId || !privateKey) throw new ProviderError("GitHub App is not configured (GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY missing).");
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`;
  const sig = createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url");
  return `${data}.${sig}`;
}

const installTokenCache = new Map<number, { token: string; expiresAt: number }>();
const installTokenInflight = new Map<number, Promise<string>>();

async function mintInstallationToken(installationId: number): Promise<string> {
  if (!Number.isInteger(installationId) || installationId <= 0)
    throw new ProviderError("Invalid GitHub App installation id.");
  const cached = installTokenCache.get(installationId);
  if (cached && cached.expiresAt > Date.now() + 120_000) return cached.token;
  const inflight = installTokenInflight.get(installationId);
  if (inflight) return inflight;
  const promise = mintInstallationTokenUncached(installationId).finally(() =>
    installTokenInflight.delete(installationId)
  );
  installTokenInflight.set(installationId, promise);
  return promise;
}

async function mintInstallationTokenUncached(installationId: number): Promise<string> {
  const jwt = signAppJwt();
  const data = await pfetch(`${API}/app/installations/${installationId}/access_tokens`, jwt, {
    method: "POST",
    body: {},
    headers: { Accept: "application/vnd.github+json" },
  });
  const token = data.token as string;
  if (installTokenCache.size > 100) installTokenCache.clear();
  installTokenCache.set(installationId, {
    token,
    expiresAt: data.expires_at ? new Date(data.expires_at).getTime() : Date.now() + 3600_000,
  });
  return token;
}

/** Which identity an endpoint acts as. "user" endpoints need a user token. */
export type GithubTokenContext = "user" | "repo";

export type GithubTokenSource =
  | { kind: "bearer"; token: string }
  | { kind: "installation"; installationId: number }
  | { kind: "missing-user-token"; installationId: number }
  | { kind: "malformed"; error: string };

/**
 * Pure token-selection decision (unit-tested): PAT/OAuth tokens act as the
 * user everywhere; an app_install connection acts as the installation for
 * repo-scoped calls and as the stored user token for user-context calls.
 */
export function selectGithubTokenSource(conn: GithubConn, context: GithubTokenContext): GithubTokenSource {
  if (conn.authType !== "app_install") return { kind: "bearer", token: conn.token };
  let parsed: { installationId?: number | string; userToken?: string };
  try {
    parsed = JSON.parse(conn.token);
  } catch {
    return { kind: "malformed", error: "Stored GitHub App connection is malformed — reconnect with /connect github." };
  }
  const installationId = Number(parsed.installationId);
  if (!Number.isInteger(installationId) || installationId <= 0)
    return { kind: "malformed", error: "GitHub App installation id missing — reconnect with /connect github." };
  if (context === "user") {
    return parsed.userToken
      ? { kind: "bearer", token: parsed.userToken }
      : { kind: "missing-user-token", installationId };
  }
  return { kind: "installation", installationId };
}

/** Resolve the bearer token to use for API calls in the given context. */
export async function githubAccessToken(conn: GithubConn, context: GithubTokenContext = "repo"): Promise<string> {
  const source = selectGithubTokenSource(conn, context);
  switch (source.kind) {
    case "bearer":
      return source.token;
    case "installation":
      return mintInstallationToken(source.installationId);
    case "missing-user-token":
      throw new ProviderError(
        "This command acts as your GitHub user, but your GitHub App connection has no user authorization token, so Tandem can't run it as you.",
        undefined,
        "Reconnect with /connect github and approve user authorization during installation, or connect with GitHub OAuth / a PAT instead. Repo-scoped commands still work through the installation."
      );
    case "malformed":
      throw new ProviderError(source.error);
  }
}

// ── Scope probe ─────────────────────────────────────────────────────

export const GITHUB_REQUIRED_SCOPES = ["repo", "workflow"] as const;

export interface GithubScopeProbe {
  /** False when GitHub doesn't report scopes (fine-grained PAT, App tokens). */
  known: boolean;
  scopes: string[];
  /** Required scopes known to be absent; empty when unknown. */
  missing: string[];
  required: string[];
  note: string;
}

/** Pure evaluation of an X-OAuth-Scopes header value (unit-tested). */
export function evaluateGithubScopes(header: string | null | undefined): GithubScopeProbe {
  const required = [...GITHUB_REQUIRED_SCOPES];
  const scopes = String(header ?? "")
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!scopes.length) {
    return {
      known: false,
      scopes: [],
      missing: [],
      required,
      note:
        "GitHub didn't report OAuth scopes for this token (fine-grained PATs and GitHub App tokens don't expose them), " +
        "so Tandem can't verify scope coverage up front — a command that needs a missing permission will fail when you run it.",
    };
  }
  const missing = required.filter((r) => !scopes.includes(r));
  return {
    known: true,
    scopes,
    missing,
    required,
    note: missing.length
      ? `This token is missing the ${missing.join(" + ")} scope(s) Tandem needs — ` +
        `${missing.includes("repo") ? "private-repo commands" : "workflow dispatch"} will fail until you reconnect with a token that has them.`
      : "Token reports the repo + workflow scopes Tandem needs.",
  };
}

/**
 * Probe a user token's scopes via the X-OAuth-Scopes response header
 * (GET /rate_limit doesn't count against the limit). Never throws:
 * an unprobeable token reports known:false with honest copy.
 */
export async function probeGithubScopes(token: string): Promise<GithubScopeProbe> {
  try {
    const res = await pfetch(`${API}/rate_limit`, token, {
      raw: true,
      headers: { Accept: "application/vnd.github+json" },
    });
    const header = typeof res.headers?.get === "function" ? res.headers.get("x-oauth-scopes") : null;
    await res.text?.().catch(() => "");
    return evaluateGithubScopes(header);
  } catch {
    return evaluateGithubScopes(null);
  }
}

// ── Validation / identity ───────────────────────────────────────────

export type GithubValidationResult = ValidationResult & {
  /** Non-fatal connect-time warning (missing/unknown scopes, no user token). */
  warning?: string;
  scopes?: GithubScopeProbe;
};

export async function validateGithub(
  token: string,
  opts: { allowAppInstall?: boolean } = {}
): Promise<GithubValidationResult> {
  // A pasted JSON blob must never trigger installation-token minting:
  // only the OAuth callback path may validate an app_install blob.
  if (token.startsWith("{")) {
    if (!opts.allowAppInstall)
      return { ok: false, error: "Paste the token itself, not JSON. Use /connect github for the GitHub App flow." };
    const conn: GithubConn = { authType: "app_install", token };
    const userSource = selectGithubTokenSource(conn, "user");
    if (userSource.kind === "malformed") return { ok: false, error: userSource.error };
    if (userSource.kind === "missing-user-token") {
      // No user token: /user can't identify anyone. Verify the installation
      // itself works, and warn that user-context commands need a reconnect.
      try {
        const installToken = await githubAccessToken(conn, "repo");
        await pfetch(`${API}/installation/repositories?per_page=1`, installToken, {
          headers: { Accept: "application/vnd.github+json" },
        });
        return {
          ok: true,
          warning:
            "Connected via a GitHub App installation without user authorization: repo-scoped commands work, " +
            "but /repos, /create_repo, /star, /unstar and /search need you to reconnect with user authorization (or OAuth / a PAT).",
        };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
    return validateUserToken((userSource as { token: string }).token);
  }
  return validateUserToken(token);
}

async function validateUserToken(bearer: string): Promise<GithubValidationResult> {
  try {
    const user = await pfetch(`${API}/user`, bearer, {
      headers: { Accept: "application/vnd.github+json" },
    });
    const scopes = await probeGithubScopes(bearer);
    return {
      ok: true,
      identity: `@${user.login}`,
      scopes,
      // Warn (don't block) on known-missing or unverifiable scopes: some
      // commands still work, and the copy says exactly what will fail.
      warning: scopes.known && !scopes.missing.length ? undefined : scopes.note,
    };
  } catch (err) {
    if (err instanceof ProviderError && err.status === 401)
      return { ok: false, error: "GitHub rejected that token (401). Check it's valid and not expired." };
    if (err instanceof ProviderError && err.status === 403)
      return { ok: false, error: "GitHub token lacks the 'read:user' scope — can't identify the account." };
    throw err;
  }
}

// ── Core ops ────────────────────────────────────────────────────────

function gh(token: string, url: string, opts: Parameters<typeof pfetch>[2] = {}) {
  return pfetch(url, token, {
    ...opts,
    headers: { Accept: "application/vnd.github+json", ...(opts.headers ?? {}) },
  });
}

export interface RepoSummary {
  fullName: string;
  private: boolean;
  url: string;
  description?: string;
  updatedAt?: string;
}

export async function listRepos(
  conn: GithubConn,
  page = 1,
  perPage = 20
): Promise<{ repos: RepoSummary[]; hasNextPage: boolean }> {
  const token = await githubAccessToken(conn, "user");
  const res = await gh(
    token,
    `${API}/user/repos?sort=pushed&direction=desc&per_page=${perPage}&page=${Math.max(1, page)}&affiliation=owner,collaborator,organization_member`,
    { raw: true }
  );
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw mapError(res.status, errData, `${API}/user/repos`);
  }
  const parsed = (await res.json()) as unknown;
  const rows = Array.isArray(parsed) ? (parsed as any[]) : [];
  const link = typeof res.headers?.get === "function" ? (res.headers.get("link") ?? "") : "";
  const hasNextPage = link.includes('rel="next"') || (!link && rows.length >= perPage);
  return {
    repos: rows.map((r) => ({
      fullName: r.full_name,
      private: r.private,
      url: r.html_url,
      description: r.description ?? undefined,
      updatedAt: r.pushed_at ?? r.updated_at ?? undefined,
    })),
    hasNextPage,
  };
}

export async function createRepo(
  conn: GithubConn,
  name: string,
  opts: { description?: string; isPrivate?: boolean; autoInit?: boolean } = {}
): Promise<RepoSummary> {
  const token = await githubAccessToken(conn, "user");
  const r = await gh(token, `${API}/user/repos`, {
    method: "POST",
    body: {
      name,
      description: opts.description,
      private: opts.isPrivate ?? true,
      auto_init: opts.autoInit ?? true,
    },
  });
  return {
    fullName: r.full_name,
    private: r.private,
    url: r.html_url,
    description: r.description ?? undefined,
    updatedAt: r.updated_at ?? undefined,
  };
}

export async function getRepo(conn: GithubConn, full: string) {
  const ref = parseRepo(full);
  if (!ref) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const r = await gh(token, `${API}/repos/${ref.owner}/${ref.repo}`);
  return {
    fullName: r.full_name,
    private: r.private,
    url: r.html_url,
    description: r.description ?? undefined,
    defaultBranch: r.default_branch,
    stars: r.stargazers_count,
    openIssues: r.open_issues_count,
    language: r.language ?? undefined,
  };
}

function safeFilePath(path: string): string {
  const segments = String(path ?? "").split("/").filter(Boolean);
  if (!segments.length || segments.some((seg) => seg === "." || seg === ".."))
    throw new ProviderError("Invalid file path.");
  return segments.map(encodeURIComponent).join("/");
}

export async function getFile(conn: GithubConn, full: string, path: string, ref?: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const f = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/contents/${safeFilePath(path)}${q}`);
  if (Array.isArray(f) || (f.type && f.type !== "file"))
    throw new ProviderError(`"${path}" is a directory, not a file — name a file inside it.`);
  const binary = f.encoding !== "base64" && Number(f.size ?? 0) > 0 && !f.content;
  const text = f.encoding === "base64"
    ? Buffer.from(String(f.content).replace(/\n/g, ""), "base64").toString("utf8")
    : String(f.content ?? "");
  return {
    name: f.name, path: f.path, size: f.size, sha: f.sha,
    text: text.slice(0, 3500), truncated: text.length > 3500, binary,
  };
}

export async function commitFile(
  conn: GithubConn,
  full: string,
  path: string,
  content: string,
  message: string,
  opts: { branch?: string; sha?: string } = {}
) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const url = `${API}/repos/${repo.owner}/${repo.repo}/contents/${safeFilePath(path)}`;
  // GitHub requires the current blob sha to update an existing file;
  // without it every edit of an existing file 422s. Fetch it first
  // (404 = create), unless the caller already supplied one.
  let sha = opts.sha;
  if (!sha) {
    const q = opts.branch ? `?ref=${encodeURIComponent(opts.branch)}` : "";
    const res = await gh(token, `${url}${q}`, { raw: true });
    if (res.ok) {
      const existing = await res.json().catch(() => null);
      if (Array.isArray(existing) || (existing?.type && existing.type !== "file"))
        throw new ProviderError(`"${path}" is a directory, not a file — name a file inside it.`);
      sha = existing?.sha;
    } else {
      const errData = await res.json().catch(() => ({}));
      if (res.status !== 404) throw mapError(res.status, errData, url);
    }
  }
  const body: Record<string, unknown> = {
    message,
    content: Buffer.from(content, "utf8").toString("base64"),
  };
  if (opts.branch) body.branch = opts.branch;
  if (sha) body.sha = sha;
  const r = await gh(token, url, { method: "PUT", body });
  return { commitSha: r.commit?.sha, htmlUrl: r.commit?.html_url, contentPath: r.content?.path, created: !sha };
}

export async function listBranches(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const rows = (await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/branches?per_page=100`)) as any[];
  return {
    branches: rows.slice(0, 20).map((b) => ({ name: b.name, protected: b.protected })),
    // Exact total when the page wasn't full; null = at least `fetched`.
    total: rows.length < 100 ? rows.length : null,
    fetched: rows.length,
  };
}

export async function createBranch(conn: GithubConn, full: string, name: string, fromBranch?: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  let from = fromBranch;
  if (!from) {
    const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}`);
    from = (r.default_branch as string | undefined) ?? "main";
  }
  // Encode per segment so slashed branch names (feature/x) still resolve.
  const refPath = from.split("/").map(encodeURIComponent).join("/");
  const base = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/git/ref/heads/${refPath}`);
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/git/refs`, {
    method: "POST",
    body: { ref: `refs/heads/${name}`, sha: base.object.sha },
  });
  return { name, from };
}

export async function listPRs(conn: GithubConn, full: string, state: "open" | "closed" | "all" = "open") {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const rows = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/pulls?state=${state}&per_page=10`);
  return (rows as any[]).map((p) => ({
    number: p.number,
    title: p.title,
    url: p.html_url,
    state: p.state,
    draft: p.draft,
    head: p.head?.ref,
    base: p.base?.ref,
  }));
}

export async function createPR(conn: GithubConn, full: string, title: string, head: string, base: string, body?: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const p = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/pulls`, {
    method: "POST",
    body: { title, head, base, body },
  });
  return { number: p.number, title: p.title, url: p.html_url };
}

export async function mergePR(conn: GithubConn, full: string, number: number, method: "merge" | "squash" | "rebase" = "squash") {
  if (!positiveId(number)) throw new ProviderError("Invalid pull request number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/pulls/${number}/merge`, {
    method: "PUT",
    body: { merge_method: method },
  });
  return { merged: Boolean(r.merged), sha: r.sha, message: r.message };
}

export async function listIssues(conn: GithubConn, full: string, state: "open" | "closed" | "all" = "open") {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  // The issues endpoint interleaves PRs; filtering after a 10-cap could
  // show zero issues while issues exist. Page through (100/page, max 5
  // pages) collecting real issues until the display cap is filled.
  const wanted = 10;
  const collected: any[] = [];
  let checked = 0;
  let exhausted = false;
  for (let page = 1; page <= 5; page++) {
    const rows = (await gh(
      token,
      `${API}/repos/${repo.owner}/${repo.repo}/issues?state=${state}&per_page=100&page=${page}`
    )) as any[];
    checked += rows.length;
    collected.push(...rows.filter((i) => !i.pull_request));
    if (rows.length < 100) { exhausted = true; break; }
    if (collected.length >= wanted) break;
  }
  return {
    issues: collected.slice(0, wanted).map((i) => ({
      number: i.number, title: i.title, url: i.html_url, state: i.state,
      labels: (i.labels ?? []).map((l: any) => l.name),
    })),
    // Exact issue total when every page was read; null = more may exist.
    total: exhausted ? collected.length : null,
    checked,
  };
}

export async function createIssue(conn: GithubConn, full: string, title: string, body?: string, labels?: string[]) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const i = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/issues`, {
    method: "POST",
    body: { title, body, labels },
  });
  return { number: i.number, title: i.title, url: i.html_url };
}

export async function closeIssue(conn: GithubConn, full: string, number: number) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const i = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/issues/${number}`, {
    method: "PATCH",
    body: { state: "closed" },
  });
  return { number: i.number, state: i.state, url: i.html_url };
}

export async function listReleases(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const rows = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/releases?per_page=10`);
  return (rows as any[]).map((r) => ({
    tag: r.tag_name,
    name: r.name,
    url: r.html_url,
    draft: r.draft,
    prerelease: r.prerelease,
    publishedAt: r.published_at ?? undefined,
  }));
}

export async function createRelease(conn: GithubConn, full: string, tag: string, name?: string, body?: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/releases`, {
    method: "POST",
    body: { tag_name: tag, name: name ?? tag, body, generate_release_notes: !body },
  });
  return { tag: r.tag_name, url: r.html_url, name: r.name };
}

export async function listWorkflows(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const data = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/workflows?per_page=100`);
  return (data.workflows ?? []).map((w: any) => ({ id: w.id, name: w.name, state: w.state, path: w.path })) as WorkflowSummary[];
}

export async function listRuns(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const data = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/runs?per_page=8`);
  return (data.workflow_runs ?? []).map((r: any) => ({
    id: r.id,
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
    url: r.html_url,
    branch: r.head_branch,
    createdAt: r.created_at,
  }));
}

export interface WorkflowSummary {
  id: number;
  name: string;
  state: string;
  path: string;
}

/**
 * If `input` is already a dispatchable ref (numeric id or workflow
 * filename), return it; a human workflow *name* returns null and must be
 * resolved against the workflow list first. Pure, unit-tested.
 */
export function workflowDispatchRef(input: string): string | null {
  const t = String(input ?? "").trim();
  if (/^\d+$/.test(t)) return t;
  const base = t.split("/").pop() ?? "";
  if (/\.ya?ml$/i.test(base)) return base;
  return null;
}

export type WorkflowResolution =
  | { status: "ok"; workflow: WorkflowSummary }
  | { status: "not-found" }
  | { status: "ambiguous"; matches: WorkflowSummary[] };

/** Resolve a workflow name (or id/filename) against a list. Pure. */
export function resolveWorkflowRef(workflows: WorkflowSummary[], input: string): WorkflowResolution {
  const t = String(input ?? "").trim();
  const lower = t.toLowerCase();
  const base = (t.split("/").pop() ?? "").toLowerCase();
  const matches = workflows.filter(
    (w) =>
      String(w.id) === t ||
      w.name.toLowerCase() === lower ||
      w.path.toLowerCase() === lower ||
      (w.path.split("/").pop() ?? "").toLowerCase() === base
  );
  if (!matches.length) return { status: "not-found" };
  if (matches.length > 1) return { status: "ambiguous", matches };
  return { status: "ok", workflow: matches[0] };
}

/**
 * Resolve user input to a dispatch ref + display label, listing workflows
 * when a name was given. Throws an honest, actionable error otherwise.
 */
export async function resolveWorkflow(
  conn: GithubConn,
  full: string,
  input: string
): Promise<{ dispatchRef: string; label: string }> {
  const direct = workflowDispatchRef(input);
  if (direct) return { dispatchRef: direct, label: direct };
  const workflows = await listWorkflows(conn, full);
  const resolved = resolveWorkflowRef(workflows, input);
  if (resolved.status === "ok")
    return { dispatchRef: String(resolved.workflow.id), label: resolved.workflow.name };
  if (resolved.status === "ambiguous")
    throw new ProviderError(
      `"${input}" matches ${resolved.matches.length} workflows (${resolved.matches.map((w) => w.path).join(", ")}). Use the filename or id from /workflow ${full}.`
    );
  throw new ProviderError(
    `No workflow named "${input}" in ${full}.` +
      (workflows.length
        ? ` Available: ${workflows.slice(0, 10).map((w) => w.name).join(", ")}${workflows.length > 10 ? ", …" : ""}.`
        : " This repo has no workflows.")
  );
}

export async function triggerWorkflow(conn: GithubConn, full: string, workflow: string, ref: string, inputs?: Record<string, string>) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  // Accept a workflow name, filename, or id: dispatch needs id/filename.
  const { dispatchRef, label } = await resolveWorkflow(conn, full, workflow);
  await gh(
    token,
    `${API}/repos/${repo.owner}/${repo.repo}/actions/workflows/${encodeURIComponent(dispatchRef)}/dispatches`,
    { method: "POST", body: { ref, inputs } }
  );
  return { workflow: label, ref, dispatched: true };
}

export async function listCollaborators(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const rows = (await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/collaborators?per_page=100`)) as any[];
  return {
    collaborators: rows.slice(0, 20).map((c) => ({
      login: c.login,
      role: c.role_name ?? (c.permissions?.admin ? "admin" : "push"),
      url: c.html_url,
    })),
    total: rows.length < 100 ? rows.length : null,
    fetched: rows.length,
  };
}

/** Make sure a repo webhook points at Tandem (used by /watch). */
export async function ensureRepoWebhook(
  conn: GithubConn,
  full: string,
  webhookUrl: string,
  secret: string,
  events: string[]
): Promise<{ created: boolean; hookId: number }> {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const hooks = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/hooks?per_page=50`);
  const existing = (hooks as any[]).find((h) => h.config?.url === webhookUrl);
  if (existing) {
    const wantEvents = events.length ? events : ["push", "pull_request", "issues", "deployment", "workflow_run", "release"];
    const sameEvents = JSON.stringify([...(existing.events ?? [])].sort()) === JSON.stringify([...wantEvents].sort());
    if (!existing.active || !sameEvents) {
      await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/hooks/${existing.id}`, {
        method: "PATCH",
        body: { active: true, events: wantEvents, config: { url: webhookUrl, content_type: "json", secret } },
      });
    }
    return { created: false, hookId: existing.id };
  }
  const hook = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/hooks`, {
    method: "POST",
    body: {
      name: "web",
      active: true,
      events: events.length ? events : ["push", "pull_request", "issues", "deployment", "workflow_run", "release"],
      config: { url: webhookUrl, content_type: "json", secret },
    },
  });
  return { created: true, hookId: hook.id };
}

// ── Website-parity operations ──────────────────────────────────────

export async function searchRepos(conn: GithubConn, q: string, perPage = 8) {
  const token = await githubAccessToken(conn, "user");
  const data = await gh(token, `${API}/search/repositories?q=${encodeURIComponent(q)}&per_page=${perPage}&sort=updated`);
  return ((data.items ?? []) as any[]).map((r) => ({
    fullName: r.full_name,
    private: r.private,
    url: r.html_url,
    description: r.description ?? undefined,
    updatedAt: r.pushed_at ?? undefined,
    stars: r.stargazers_count ?? 0,
  }));
}

export async function searchIssues(conn: GithubConn, q: string, perPage = 8) {
  const token = await githubAccessToken(conn, "user");
  const data = await gh(token, `${API}/search/issues?q=${encodeURIComponent(q)}&per_page=${perPage}`);
  return ((data.items ?? []) as any[]).map((i) => ({
    number: i.number,
    title: i.title,
    url: i.html_url,
    state: i.state,
    repo: String(i.repository_url ?? "").split("/repos/")[1] ?? "",
    isPR: Boolean(i.pull_request),
  }));
}

export async function listCommits(conn: GithubConn, full: string, ref?: string, perPage = 10) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const q = `?per_page=${perPage}${ref ? `&sha=${encodeURIComponent(ref)}` : ""}`;
  const rows = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/commits${q}`);
  return ((rows ?? []) as any[]).map((c) => ({
    sha: String(c.sha ?? "").slice(0, 7),
    message: String(c.commit?.message ?? "").split("\n")[0],
    author: c.commit?.author?.name ?? c.author?.login ?? "?",
    date: c.commit?.author?.date,
    url: c.html_url,
  }));
}

export async function getCommit(conn: GithubConn, full: string, sha: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const c = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(sha)}`);
  return {
    sha: String(c.sha ?? "").slice(0, 7),
    message: String(c.commit?.message ?? ""),
    author: c.commit?.author?.name ?? "?",
    date: c.commit?.author?.date,
    url: c.html_url,
    stats: { additions: c.stats?.additions ?? 0, deletions: c.stats?.deletions ?? 0 },
    filesTotal: ((c.files ?? []) as any[]).length,
    files: ((c.files ?? []) as any[]).slice(0, 15).map((f) => ({
      name: f.filename,
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0,
      status: f.status,
    })),
  };
}

export interface CheckSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

/** Pure check-runs rollup (unit-tested). */
export function summarizeChecks(runs: { status?: string; conclusion?: string | null }[]): CheckSummary {
  const out: CheckSummary = { total: runs.length, passed: 0, failed: 0, pending: 0 };
  for (const r of runs) {
    if (r.status !== "completed") out.pending++;
    else if (["success", "neutral", "skipped"].includes(r.conclusion ?? "")) out.passed++;
    else out.failed++;
  }
  return out;
}

export async function getPR(conn: GithubConn, full: string, number: number) {
  if (!positiveId(number)) throw new ProviderError("Invalid pull request number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const p = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/pulls/${number}`);
  // Best-effort checks summary for the head commit; null = unavailable,
  // never a reason to fail the PR view/merge confirmation.
  let checks: CheckSummary | null = null;
  const headSha = p.head?.sha;
  if (headSha) {
    try {
      const data = await gh(
        token,
        `${API}/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`
      );
      checks = summarizeChecks((data.check_runs ?? []) as any[]);
    } catch {
      checks = null;
    }
  }
  return {
    number: p.number,
    title: p.title,
    body: String(p.body ?? "").slice(0, 500),
    state: p.state,
    merged: Boolean(p.merged),
    draft: Boolean(p.draft),
    // null means GitHub hasn't computed mergeability yet — not "yes".
    mergeable: (p.mergeable ?? null) as boolean | null,
    mergeableState: (p.mergeable_state ?? undefined) as string | undefined,
    checks,
    url: p.html_url,
    author: p.user?.login ?? "?",
    head: p.head?.ref ?? "?",
    base: p.base?.ref ?? "?",
    changedFiles: p.changed_files ?? 0,
  };
}

export async function commentPR(conn: GithubConn, full: string, number: number, body: string) {
  if (!positiveId(number)) throw new ProviderError("Invalid pull request number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const c = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/issues/${number}/comments`, {
    method: "POST",
    body: { body },
  });
  return { url: c.html_url };
}

export async function setPRState(conn: GithubConn, full: string, number: number, state: "open" | "closed") {
  if (!positiveId(number)) throw new ProviderError("Invalid pull request number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const p = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/pulls/${number}`, {
    method: "PATCH",
    body: { state },
  });
  return { number: p.number, state: p.state };
}

export async function getIssue(conn: GithubConn, full: string, number: number) {
  if (!positiveId(number)) throw new ProviderError("Invalid issue number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const i = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/issues/${number}`);
  return {
    number: i.number,
    title: i.title,
    body: String(i.body ?? "").slice(0, 500),
    state: i.state,
    url: i.html_url,
    author: i.user?.login ?? "?",
    labels: ((i.labels ?? []) as any[]).map((l) => l.name ?? String(l)),
    assignees: ((i.assignees ?? []) as any[]).map((a) => a.login),
  };
}

export async function commentIssue(conn: GithubConn, full: string, number: number, body: string) {
  return commentPR(conn, full, number, body);
}

export async function setIssueState(conn: GithubConn, full: string, number: number, state: "open" | "closed") {
  if (!positiveId(number)) throw new ProviderError("Invalid issue number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const i = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/issues/${number}`, {
    method: "PATCH",
    body: { state },
  });
  return { number: i.number, state: i.state };
}

export async function labelIssue(conn: GithubConn, full: string, number: number, labels: string[]) {
  if (!positiveId(number)) throw new ProviderError("Invalid issue number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/issues/${number}/labels`, {
    method: "POST",
    body: { labels },
  });
  return { labels };
}

export async function starRepo(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn, "user");
  await gh(token, `${API}/user/starred/${repo.owner}/${repo.repo}`, { method: "PUT", body: {} });
  return true;
}

export async function unstarRepo(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn, "user");
  await gh(token, `${API}/user/starred/${repo.owner}/${repo.repo}`, { method: "DELETE" });
  return true;
}

export async function forkRepo(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn, "user");
  const f = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/forks`, { method: "POST", body: {} });
  return { fullName: f.full_name, url: f.html_url };
}

export async function updateRepo(
  conn: GithubConn,
  full: string,
  patch: { description?: string; private?: boolean }
) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}`, { method: "PATCH", body: patch });
  return { fullName: r.full_name, private: r.private, description: r.description };
}

export async function deleteRepo(conn: GithubConn, full: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}`, { method: "DELETE" });
  return true;
}

export async function getRun(conn: GithubConn, full: string, runId: number) {
  if (!positiveId(runId)) throw new ProviderError("Invalid run id.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}`);
  return {
    id: r.id, name: r.name, status: r.status, conclusion: r.conclusion,
    url: r.html_url, branch: r.head_branch, createdAt: r.created_at,
  };
}

export async function cancelRun(conn: GithubConn, full: string, runId: number) {
  if (!positiveId(runId)) throw new ProviderError("Invalid run id.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}/cancel`, { method: "POST", body: {} });
  return true;
}

export async function rerunRun(conn: GithubConn, full: string, runId: number) {
  if (!positiveId(runId)) throw new ProviderError("Invalid run id.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}/rerun`, { method: "POST", body: {} });
  return true;
}

/** Remove Tandem's repo webhook (used by /unwatch when no watchers remain). */
export async function deleteRepoWebhook(conn: GithubConn, full: string, webhookUrl: string): Promise<boolean> {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const hooks = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/hooks?per_page=50`);
  const existing = (hooks as any[]).find((h) => h.config?.url === webhookUrl);
  if (!existing) return false;
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/hooks/${existing.id}`, { method: "DELETE" });
  return true;
}

// ── Org repos, file/branch delete, tree, checks, job logs, inbox ──

const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** Create a repo inside an organization the user can create repos in. */
export async function createOrgRepo(
  conn: GithubConn,
  org: string,
  name: string,
  opts: { description?: string; isPrivate?: boolean; autoInit?: boolean } = {}
): Promise<RepoSummary> {
  if (!ORG_RE.test(org)) throw new ProviderError(`"${org}" isn't a valid organization name.`);
  const token = await githubAccessToken(conn, "user");
  const r = await gh(token, `${API}/orgs/${encodeURIComponent(org)}/repos`, {
    method: "POST",
    body: {
      name,
      description: opts.description,
      private: opts.isPrivate ?? true,
      auto_init: opts.autoInit ?? true,
    },
  });
  return {
    fullName: r.full_name,
    private: r.private,
    url: r.html_url,
    description: r.description ?? undefined,
    updatedAt: r.updated_at ?? undefined,
  };
}

/** Delete one file. Resolves the blob sha first; GitHub requires it. */
export async function deleteFile(
  conn: GithubConn,
  full: string,
  path: string,
  opts: { branch?: string; message?: string; sha?: string } = {}
) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  let sha = opts.sha;
  if (!sha) {
    const existing = await getFile(conn, full, path, opts.branch);
    sha = existing.sha;
  }
  const body: Record<string, unknown> = {
    message: opts.message ?? `Delete ${path} via Tandem`,
    sha,
  };
  if (opts.branch) body.branch = opts.branch;
  const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/contents/${safeFilePath(path)}`, {
    method: "DELETE",
    body,
  });
  return { commitSha: r.commit?.sha, htmlUrl: r.commit?.html_url };
}

export interface TreeEntry {
  path: string;
  type: string; // blob | tree
  size?: number;
}

/** Recursive repo tree for a branch (default branch when omitted). */
export async function getRepoTree(
  conn: GithubConn,
  full: string,
  branch?: string
): Promise<{ branch: string; entries: TreeEntry[]; truncated: boolean; total: number }> {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  let ref = branch;
  if (!ref) {
    const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}`);
    ref = (r.default_branch as string | undefined) ?? "main";
  }
  const data = await gh(
    token,
    `${API}/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`
  );
  const rows = (data.tree ?? []) as any[];
  return {
    branch: ref,
    entries: rows.map((e) => ({ path: e.path, type: e.type, size: e.size ?? undefined })),
    truncated: Boolean(data.truncated),
    total: rows.length,
  };
}

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
}

/** Detailed checks for a PR head: check-runs + legacy commit statuses. */
export async function getPRChecks(
  conn: GithubConn,
  full: string,
  number: number
): Promise<{
  number: number;
  title: string;
  headSha: string;
  summary: CheckSummary;
  runs: CheckRunSummary[];
  combinedStatus?: string;
}> {
  if (!positiveId(number)) throw new ProviderError("Invalid pull request number.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const p = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/pulls/${number}`);
  const headSha = String(p.head?.sha ?? "");
  if (!headSha) throw new ProviderError(`PR #${number} has no head commit to check.`);
  const data = await gh(
    token,
    `${API}/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`
  );
  const runs: CheckRunSummary[] = ((data.check_runs ?? []) as any[]).map((r) => ({
    name: r.name,
    status: r.status,
    conclusion: r.conclusion ?? null,
    url: r.html_url ?? undefined,
  }));
  let combinedStatus: string | undefined;
  try {
    const combined = await gh(
      token,
      `${API}/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(headSha)}/status`
    );
    if (combined?.total_count > 0) combinedStatus = String(combined.state);
  } catch {
    combinedStatus = undefined; // statuses are optional detail
  }
  return {
    number: p.number,
    title: p.title,
    headSha: headSha.slice(0, 7),
    summary: summarizeChecks(runs),
    runs,
    combinedStatus,
  };
}

/** Delete a branch ref. Refuses the default branch. */
export async function deleteBranch(conn: GithubConn, full: string, branch: string) {
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const r = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}`);
  if (branch === r.default_branch)
    throw new ProviderError(`"${branch}" is the default branch of ${full} — GitHub won't delete it, and neither will Tandem.`);
  const refPath = branch.split("/").map(encodeURIComponent).join("/");
  await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/git/refs/heads/${refPath}`, { method: "DELETE" });
  return { branch };
}

export interface RunJobSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
}

export async function listRunJobs(conn: GithubConn, full: string, runId: number): Promise<RunJobSummary[]> {
  if (!positiveId(runId)) throw new ProviderError("Invalid run id.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  const data = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}/jobs?per_page=50`);
  return ((data.jobs ?? []) as any[]).map((j) => ({
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion ?? null,
    url: j.html_url ?? undefined,
  }));
}

/**
 * Tail of one job's log. GitHub redirects to a signed plain-text URL;
 * the redirect is followed manually WITHOUT the Authorization header,
 * so the token only ever goes to api.github.com. The signed URL is
 * never logged or echoed. Output is secret-redacted.
 */
export async function getJobLogTail(
  conn: GithubConn,
  full: string,
  jobId: number,
  tailLines = 40
): Promise<{ lines: string[]; totalLines: number }> {
  if (!positiveId(jobId)) throw new ProviderError("Invalid job id.");
  const repo = parseRepo(full);
  if (!repo) throw new ProviderError(`"${full}" isn't in owner/name form.`);
  const token = await githubAccessToken(conn);
  let res = await gh(token, `${API}/repos/${repo.owner}/${repo.repo}/actions/jobs/${jobId}/logs`, {
    raw: true,
    redirect: "manual",
    headers: { Accept: "text/plain" },
  });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    await res.text().catch(() => "");
    if (!location || !location.startsWith("https://"))
      throw new ProviderError("GitHub returned an unexpected redirect for the job log.");
    res = await fetch(location, {
      signal: AbortSignal.timeout(20000),
      headers: { Accept: "text/plain", "User-Agent": "Tandem-Bot" },
    });
  }
  const text = (await res.text()).slice(0, 2_000_000);
  if (!res.ok) {
    let data: any = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text.slice(0, 200) };
    }
    throw mapError(res.status, data, `${API}/repos/${repo.owner}/${repo.repo}/actions/jobs/${jobId}/logs`);
  }
  const all: string[] = text.split("\n").filter((l: string) => l.trim().length > 0);
  return {
    lines: all.slice(-tailLines).map((l: string) => redactSecrets(l).slice(0, 250)),
    totalLines: all.length,
  };
}

export interface NotificationSummary {
  id: string;
  title: string;
  type: string;
  repo: string;
  reason: string;
  unread: boolean;
  updatedAt?: string;
  url?: string;
}

/** The user's notification inbox. Needs a user token + notifications scope. */
export async function listNotifications(
  conn: GithubConn,
  opts: { all?: boolean; perPage?: number } = {}
): Promise<NotificationSummary[]> {
  const token = await githubAccessToken(conn, "user");
  const rows = await gh(
    token,
    `${API}/notifications?all=${opts.all ? "true" : "false"}&per_page=${opts.perPage ?? 20}`
  );
  return ((rows ?? []) as any[]).map((n) => ({
    id: String(n.id),
    title: n.subject?.title ?? "(no title)",
    type: n.subject?.type ?? "Notification",
    repo: n.repository?.full_name ?? "",
    reason: n.reason ?? "",
    unread: Boolean(n.unread),
    updatedAt: n.updated_at ?? undefined,
    url: n.repository?.html_url ?? undefined,
  }));
}

export async function markNotificationRead(conn: GithubConn, threadId: string) {
  if (!/^\d+$/.test(String(threadId))) throw new ProviderError("Invalid notification id.");
  const token = await githubAccessToken(conn, "user");
  await gh(token, `${API}/notifications/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: {} });
  return true;
}

export async function markAllNotificationsRead(conn: GithubConn) {
  const token = await githubAccessToken(conn, "user");
  await gh(token, `${API}/notifications`, {
    method: "PUT",
    body: { last_read_at: new Date().toISOString(), read: true },
  });
  return true;
}
