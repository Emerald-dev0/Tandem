/**
 * Provider registry — one place that knows every service Tandem talks to.
 *
 * Each provider module (github/vercel/cloudflare/render) implements its
 * API operations as plain async functions. This registry holds identity
 * metadata + token validation dispatch used by the connect flows.
 */

import { pfetch, ProviderError } from "./http.js";
import { validateGithub, githubAccessToken } from "./github.js";
import { validateVercel } from "./vercel.js";
import { validateCloudflare } from "./cloudflare.js";
import { validateRender } from "./render.js";

export interface ProviderDef {
  name: string;
  displayName: string;
  icon: string;
  /** How this provider prefers to connect. */
  connectKind: "oauth" | "key";
  /** What the user should create and paste as a token (fallback path). */
  tokenHelp: string;
  /** Short scope guidance shown in /connections. */
  scopesHint: string;
}

export const PROVIDER_LIST: ProviderDef[] = [
  {
    name: "github",
    displayName: "GitHub",
    icon: "🐙",
    connectKind: "oauth",
    tokenHelp:
      "Create a Personal Access Token at github.com → Settings → Developer settings → Personal access tokens (classic). Give it repo + workflow + read:org scopes (add notifications for /gh-notifications, delete_repo only if you want Tandem to delete repos).",
    scopesHint: "repo, workflow, read:org (+ notifications for /gh-notifications), or install the Tandem GitHub App",
  },
  {
    name: "vercel",
    displayName: "Vercel",
    icon: "▲",
    connectKind: "oauth",
    tokenHelp:
      "Create a token at vercel.com → Account Settings → Tokens. Each connected account keeps its own team choice (/vercel-team); commands use the active account only.",
    scopesHint: "full account access (OAuth) or a token with project scope; per-account team via /vercel-team",
  },
  {
    name: "cloudflare",
    displayName: "Cloudflare",
    icon: "☁️",
    connectKind: "oauth",
    tokenHelp:
      "Create an API token at dash.cloudflare.com → Profile → API Tokens. Grant Zone:Read + DNS:Edit for your zones (add Zone:Cache Purge for /purge, Zone Settings:Edit for /security-level, and account reads — Workers Scripts, Pages, R2, KV, D1, Analytics — for /workers, /pages, /r2, /kv, /d1, /analytics).",
    scopesHint: "Zone:Read, DNS:Edit (+ Cache Purge, Zone Settings:Edit, Workers/Pages/R2/KV/D1/Analytics reads for those commands)",
  },
  {
    name: "render",
    displayName: "Render",
    icon: "🟣",
    connectKind: "key",
    tokenHelp:
      "Create an API key at dashboard.render.com → Account Settings → API Keys. Note: services Tandem creates use Render's paid starter plan.",
    scopesHint: "full access key",
  },
];

export const PROVIDERS = PROVIDER_LIST.map((p) => p.name);

export function providerDef(name: string): ProviderDef | undefined {
  return PROVIDER_LIST.find((p) => p.name === name.toLowerCase());
}

export interface ValidationResult {
  ok: boolean;
  /**
   * Who the token belongs to — e.g. "@octocat" or "you@example.com".
   * Vercel team choice is stored per account (teamId/teamSlug), never in
   * the identity; validation returns the plain identity.
   */
  identity?: string;
  error?: string;
  /** Non-blocking concern, e.g. missing OAuth scopes. Show on connect. */
  warning?: string;
  scopes?: unknown;
}

/**
 * Verify a token against the provider's own API and learn whose it is.
 * `token` may be a plain PAT/key; for GitHub it can also be the JSON blob
 * an app_install connection stores (handled inside github.ts).
 */
export async function validateToken(provider: string, token: string, opts: { allowAppInstall?: boolean } = {}): Promise<ValidationResult> {
  const clean = token.trim();
  if (clean.length < 8) return { ok: false, error: "That token looks too short — check you copied the whole thing." };
  try {
    switch (provider) {
      case "github":
      case "github_app":
        return await validateGithub(clean, opts);
      case "vercel":
        return await validateVercel(clean);
      case "cloudflare":
        return await validateCloudflare(clean);
      case "render":
        return await validateRender(clean);
      default:
        return { ok: false, error: `Unknown provider "${provider}".` };
    }
  } catch (err) {
    if (err instanceof ProviderError) return { ok: false, error: err.message };
    return { ok: false, error: `Couldn't reach ${provider} to verify: ${(err as Error).message}` };
  }
}

export { githubAccessToken, ProviderError, pfetch };
