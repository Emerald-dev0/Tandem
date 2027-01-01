/**
 * OAuth callback: GET /api/oauth/callback?provider=...&state=...&code=...
 * (GitHub App installs arrive as ?installation_id=...&setup_action=install&state=...)
 *
 * Exchange code for a token, validate against the provider, encrypt into
 * the vault, then deep-link the user back to the bot. The consumed state
 * carries the account binding the user chose in Telegram (add a new
 * account, or replace one exact accountId); the save honours only that
 * binding, so this endpoint cannot overwrite a different account.
 * Failures (including the user declining at the provider) deep-link
 * back too, with an
 * oauth_fail_<provider> start payload, so the bot can offer a retry.
 * When the bot username is not known, a plain HTML page is the fallback.
 */

import { exchangeCode, storageProvider, oauthBinding } from "../../../dist/oauth.js";
import { consumeOAuthState, saveConnection, listConnections, getBotUsername, logActivity, clearPending } from "../../../dist/store.js";
import { providerEnabled } from "../../../dist/config.js";
import { validateToken } from "../../../dist/providers/index.js";

const VALID = new Set(["github", "github_app", "vercel", "cloudflare"]);

export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "GET only" });

  const q = req.query ?? {};
  const state = String(q.state ?? "");
  const code = q.code ? String(q.code) : undefined;
  const installationId = q.installation_id ? String(q.installation_id) : undefined;

  // Label used only for the deep-link payload and error page. It comes
  // from the consumed state when there is one; the query value is only a
  // display hint for expired links and never binds an account.
  let providerRaw = VALID.has(String(q.provider ?? "")) ? String(q.provider) : "";
  let session = null;
  try {
    // Single-use state is mandatory. No fallback guessing: if GitHub drops
    // state, the connect fails and the user retries. Binding an account to
    // "whoever happens to be pending" is an account-takeover shape.
    // Consume first so a declined or failed attempt burns the link.
    session = state ? await consumeOAuthState(state) : null;
    if (session) providerRaw = String(session.provider ?? "");

    if (q.error) {
      // User declined (or the provider refused) at the consent screen.
      console.error("oauth callback provider error:", String(q.error).slice(0, 80));
      return fail(res, providerRaw, "the provider declined the connection. Send /connect to try again.", session, "declined");
    }
    if (!session) {
      return fail(res, providerRaw, "this connect link expired or was already used. Send /connect again.", null, "expired");
    }
    if (q.provider && String(q.provider) !== session.provider) {
      return fail(res, providerRaw, "this link could not be identified. Send /connect and try again.", session, "mismatch");
    }
    if (!VALID.has(providerRaw) || !providerEnabled(storageProvider(providerRaw))) {
      return fail(res, providerRaw, "this link could not be identified. Send /connect and try again.", session, "mismatch");
    }

    // Account binding from the state record: add a new account, or
    // replace exactly the accountId the user picked in Telegram. A
    // malformed binding fails closed; nothing is saved to a guessed slot.
    const binding = oauthBinding(session);
    if (!binding) {
      return fail(res, providerRaw, "this connect link was incomplete. Send /connect and choose add or replace again.", session, "binding");
    }
    if (binding.mode === "replace") {
      const accounts = await listConnections(session.userId, storageProvider(providerRaw));
      if (!accounts.some((a) => a.accountId === binding.accountId)) {
        return fail(
          res,
          providerRaw,
          "the account you were replacing is no longer connected, so nothing was saved. Send /connect and choose again.",
          session,
          "binding"
        );
      }
    }

    const exchanged = await exchangeCode(providerRaw, { code, installationId });
    const check = exchanged.identity
      ? { ok: true, identity: exchanged.identity }
      : await validateToken(storageProvider(providerRaw), exchanged.token, { allowAppInstall: providerRaw === "github_app" });
    if (!check.ok) {
      return fail(res, providerRaw, "the provider rejected the connection. Send /connect to try again.", session, "validate");
    }

    const saved = await saveConnection(
      session.userId,
      storageProvider(providerRaw),
      exchanged.token,
      check.identity,
      exchanged.authType,
      { mode: binding.mode, accountId: binding.accountId }
    );
    // Logged once, here, where the connection is actually saved. The bot's
    // connected_<provider> start handler must not log it again. Detail is
    // provider + account label only, never the token.
    const accountLabel = String(saved?.label || check.identity || providerLabel(providerRaw))
      .replace(/\s*\[(?:team:[^\]]+|personal)\]\s*$/i, "");
    await logActivity(
      session.userId,
      storageProvider(providerRaw),
      "connected",
      `${storageProvider(providerRaw)}:${accountLabel}`
    );
    await clearPending(session.userId).catch(() => {});

    const botUser = await botUsername();
    const label = providerLabel(providerRaw);
    if (botUser) {
      res.writeHead(302, {
        Location: `https://t.me/${botUser}?start=connected_${label}`,
      });
      return res.end();
    }
    return res.status(200).send(successHtml(label, accountLabel, botUser));
  } catch (err) {
    console.error("oauth callback error:", err?.name ?? "error", String(err?.message ?? "").slice(0, 160));
    return fail(res, providerRaw, "connection failed. Send /connect in Telegram to try again.", session, "exchange");
  }
}

/** github_app connections are labelled github in start payloads. */
function providerLabel(provider) {
  if (provider === "github_app") return "github";
  return VALID.has(provider) ? provider : "connection";
}

/** Stored bot username, validated. Null when unknown or storage fails. */
async function botUsername() {
  try {
    const raw = await getBotUsername();
    return raw && /^[A-Za-z0-9_]{5,32}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Failure path: clear any pending flow for the user, then deep-link back
 * to the bot with oauth_fail_<provider> so it can offer /connect again.
 * Falls back to an HTML page (with a bot link if the username is known
 * but the redirect is not used) when the username is unknown.
 */
async function fail(res, provider, reason, session, code = "unknown") {
  if (session?.userId != null) await clearPending(session.userId).catch(() => {});
  const label = providerLabel(provider);
  const botUser = await botUsername();
  if (botUser) {
    res.writeHead(302, {
      Location: `https://t.me/${botUser}?start=oauth_fail_${label}_${code}`,
    });
    return res.end();
  }
  return res.status(200).send(failHtml(label, reason, botUser));
}

function esc(s) {
  return String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
}

function backLink(botUser, fallback) {
  return botUser
    ? `<p><a href="https://t.me/${esc(botUser)}">Back to @${esc(botUser)}</a></p>`
    : `<p>${esc(fallback)}</p>`;
}

function successHtml(provider, identity, botUser) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Tandem: connected</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;max-width:520px;margin:80px auto;padding:0 24px;text-align:center;color:#1a1a2e}</style>
</head><body><h1>✅ Connected!</h1>
<p><b>${esc(provider)}</b> is now linked${identity ? ` as <b>${esc(identity)}</b>` : ""}.</p>
<p>You can close this page. In Telegram, send /connections to see your services.</p>
${backLink(botUser, "Head back to Telegram and send /connections.")}</body></html>`;
}

function failHtml(provider, reason, botUser) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Tandem: connection failed</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;max-width:520px;margin:80px auto;padding:0 24px;text-align:center;color:#1a1a2e}</style>
</head><body><h1>😕 Connection failed</h1>
<p><b>${esc(provider)}</b>: ${esc(reason)}</p>
${backLink(botUser, "Head back to Telegram and send /connect to try again.")}</body></html>`;
}
