/**
 * OAuth flows — "log in with provider" instead of pasting tokens.
 *
 * The bot stores a single-use state nonce, hands the user a link to
 * /api/oauth/start, which redirects to the provider's consent screen.
 * The provider calls back /api/oauth/callback with a code; we exchange
 * it for a token, validate it, encrypt it into the vault, and deep-link
 * the user back into Telegram.
 *
 * GitHub gets three options, in order of preference:
 *  1. GitHub App   — "install Tandem on your account" (app_install)
 *  2. GitHub OAuth — classic "Log in with GitHub" (oauth)
 *  3. PAT paste    — fallback (handled by the bot's token intake)
 */

import { config, oauthEnabled, providerEnabled } from "./config.js";
import { pfetch } from "./providers/http.js";

export type OAuthProvider = "github" | "github_app" | "vercel" | "cloudflare";

export function callbackUrl(): string {
  return `${config.publicBaseUrl}/api/oauth/callback`;
}

/** Where /api/oauth/start should send the user. */
export function buildAuthorizeUrl(provider: OAuthProvider, state: string): string {
  const cb = encodeURIComponent(callbackUrl());
  switch (provider) {
    case "github":
      return (
        `https://github.com/login/oauth/authorize` +
        `?client_id=${encodeURIComponent(config.oauth.github.clientId)}` +
        `&redirect_uri=${cb}` +
        `&scope=${encodeURIComponent("repo workflow read:org read:user")}` +
        `&state=${encodeURIComponent(state)}`
      );
    case "github_app":
      // GitHub preserves ?state through the install flow to the Setup URL.
      return `https://github.com/apps/${config.oauth.githubApp.slug}/installations/new?state=${encodeURIComponent(state)}`;
    case "vercel":
      return (
        `https://vercel.com/oauth/authorize` +
        `?client_id=${encodeURIComponent(config.oauth.vercel.clientId)}` +
        `&redirect_uri=${cb}` +
        `&state=${encodeURIComponent(state)}`
      );
    case "cloudflare":
      return (
        `https://dash.cloudflare.com/oauth2/auth` +
        `?client_id=${encodeURIComponent(config.oauth.cloudflare.clientId)}` +
        `&redirect_uri=${cb}` +
        `&response_type=code` +
        `&scope=${encodeURIComponent("user:read zone:read zone:write")}` +
        `&state=${encodeURIComponent(state)}`
      );
    default:
      throw new Error(`Unknown OAuth provider "${provider}"`);
  }
}

export interface ExchangedToken {
  token: string;
  authType: "oauth" | "app_install";
  identity?: string;
}

/**
 * Exchange an authorization code (and, for GitHub App installs, the
 * installation id) for a storable credential.
 */
export async function exchangeCode(
  provider: OAuthProvider,
  params: { code?: string; installationId?: string }
): Promise<ExchangedToken> {
  switch (provider) {
    case "github": {
      const data = await pfetch("https://github.com/login/oauth/access_token", null, {
        method: "POST",
        form: {
          client_id: config.oauth.github.clientId,
          client_secret: config.oauth.github.clientSecret,
          code: params.code ?? "",
        },
        headers: { Accept: "application/json" },
      });
      if (!data.access_token) throw new Error(data.error_description || data.error || "GitHub gave no token.");
      return { token: data.access_token, authType: "oauth" };
    }
    case "github_app": {
      const installationId = Number(params.installationId);
      if (!Number.isInteger(installationId) || installationId <= 0)
        throw new Error("GitHub did not send a valid installation id.");
      // Ownership proof is mandatory: exchange the user authorization code,
      // then bind only an installation that belongs to that GitHub user.
      // Without this, anyone could bind someone else's installation id.
      if (!params.code)
        throw new Error("GitHub App connect needs user authorization. Enable 'Request user authorization during installation' on the GitHub App, then reconnect.");
      const data = await pfetch("https://github.com/login/oauth/access_token", null, {
        method: "POST",
        form: {
          client_id: config.oauth.githubApp.clientId || config.oauth.github.clientId,
          client_secret: config.oauth.githubApp.clientSecret || config.oauth.github.clientSecret,
          code: params.code,
        },
        headers: { Accept: "application/json" },
      });
      if (!data.access_token) throw new Error("GitHub user authorization failed. Reconnect and try again.");
      const userToken: string = data.access_token;
      const installs = await pfetch("https://api.github.com/user/installations?per_page=100", userToken, {
        headers: { Accept: "application/vnd.github+json" },
      });
      const mine = (installs.installations ?? []).some((i: any) => Number(i.id) === installationId);
      if (!mine) throw new Error("That GitHub App installation does not belong to your GitHub account.");
      const me = await pfetch("https://api.github.com/user", userToken, {
        headers: { Accept: "application/vnd.github+json" },
      });
      // Both halves are stored: installationId mints installation tokens
      // for repo-scoped calls; userToken is what user-context endpoints
      // (/user, /user/repos, star/unstar/fork, search) run as — see
      // selectGithubTokenSource in providers/github.ts. If the app is
      // configured with expiring user tokens, this token will eventually
      // 401 and the user reconnects; no refresh token is stored today.
      return {
        token: JSON.stringify({ installationId, userToken }),
        authType: "app_install",
        identity: me?.login ? `@${me.login}` : undefined,
      };
    }
    case "vercel": {
      const data = await pfetch("https://api.vercel.com/v2/oauth/access_token", null, {
        method: "POST",
        form: {
          client_id: config.oauth.vercel.clientId,
          client_secret: config.oauth.vercel.clientSecret,
          code: params.code ?? "",
          redirect_uri: callbackUrl(),
        },
      });
      if (!data.access_token) throw new Error(data.error_description || "Vercel gave no token.");
      return { token: data.access_token, authType: "oauth" };
    }
    case "cloudflare": {
      const data = await pfetch("https://dash.cloudflare.com/oauth2/token", null, {
        method: "POST",
        form: {
          client_id: config.oauth.cloudflare.clientId,
          client_secret: config.oauth.cloudflare.clientSecret,
          code: params.code ?? "",
          redirect_uri: callbackUrl(),
          grant_type: "authorization_code",
        },
      });
      if (!data.access_token) throw new Error(data.error_description || "Cloudflare gave no token.");
      return { token: data.access_token, authType: "oauth" };
    }
    default:
      throw new Error(`Unknown OAuth provider "${provider}"`);
  }
}

/** Which connect options are actually configured right now. */
export function connectOptions(): { provider: OAuthProvider; label: string; kind: "install" | "login" }[] {
  const out: { provider: OAuthProvider; label: string; kind: "install" | "login" }[] = [];
  if (oauthEnabled("github_app"))
    out.push({ provider: "github_app", label: "🐙 Install GitHub App", kind: "install" });
  if (oauthEnabled("github"))
    out.push({ provider: "github", label: "🐙 Log in with GitHub", kind: "login" });
  if (oauthEnabled("vercel"))
    out.push({ provider: "vercel", label: "▲ Log in with Vercel", kind: "login" });
  if (oauthEnabled("cloudflare") && providerEnabled("cloudflare"))
    out.push({ provider: "cloudflare", label: "☁️ Log in with Cloudflare", kind: "login" });
  return out;
}

/** Normalized provider key for storage ("github_app" connections live under "github"). */
export function storageProvider(provider: OAuthProvider): string {
  return provider === "github_app" ? "github" : provider;
}

export type ConnectMode = "add" | "replace" | "upsert-identity";

/**
 * The account binding carried by an OAuth state record. The bot binds the
 * mode (and, for replace, the exact accountId) when it mints the connect
 * link, so the callback can only ever write the slot the user picked —
 * query-string values never decide this.
 *
 * Returns null for a malformed binding (replace without an accountId, or
 * an unknown mode): the caller must fail the connect rather than guess a
 * slot. A state with no mode at all predates multi-account links and
 * keeps the old upsert-by-identity behaviour.
 */
export function oauthBinding(
  state: { mode?: string; accountId?: string } | null | undefined
): { mode: ConnectMode; accountId?: string } | null {
  if (!state) return null;
  const accountId = state.accountId ? String(state.accountId) : undefined;
  switch (state.mode) {
    case undefined:
    case "":
      return { mode: "upsert-identity", accountId };
    case "add":
    case "upsert-identity":
      return { mode: state.mode, accountId };
    case "replace":
      return accountId ? { mode: "replace", accountId } : null;
    default:
      return null;
  }
}
