/**
 * OAuth callback — GET /api/oauth/callback?provider=...&state=...&code=...
 * (GitHub App installs arrive as ?installation_id=...&setup_action=install&state=...)
 *
 * Exchange code → token, validate against the provider, encrypt into the
 * vault, then deep-link the user back to the bot.
 */

import { exchangeCode, storageProvider } from "../../../dist/oauth.js";
import { consumeOAuthState, saveConnection, getBotUsername, logActivity, clearPending } from "../../../dist/store.js";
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

  let providerRaw = "";
  try {
    // Single-use state is mandatory. No fallback guessing: if GitHub drops
    // state, the connect fails and the user retries. Binding an account to
    // "whoever happens to be pending" is an account-takeover shape.
    const session = state ? await consumeOAuthState(state) : null;
    providerRaw = String(session?.provider ?? "");
    if (q.provider && session && String(q.provider) !== session.provider) {
      return fail(res, providerRaw || "connection", "this link couldn't be identified — send /connect and try again");
    }
    if (!VALID.has(providerRaw) || !providerEnabled(storageProvider(providerRaw))) {
      return fail(res, "connection", "this link couldn't be identified — send /connect and try again");
    }
    if (q.error) {
      return fail(res, providerRaw, "the provider declined the connection — send /connect to try again");
    }
    if (!session) {
      return fail(res, providerRaw, "connect link expired or already used — send /connect again");
    }

    const exchanged = await exchangeCode(providerRaw, { code, installationId });
    const check = exchanged.identity
      ? { ok: true, identity: exchanged.identity }
      : await validateToken(storageProvider(providerRaw), exchanged.token, { allowAppInstall: providerRaw === "github_app" });
    if (!check.ok) {
      return fail(res, providerRaw, "the provider rejected the connection — send /connect to try again");
    }

    await saveConnection(
      session.userId,
      storageProvider(providerRaw),
      exchanged.token,
      check.identity,
      exchanged.authType
    );
    await logActivity(session.userId, storageProvider(providerRaw), "connected", check.identity ?? undefined);
    await clearPending(session.userId).catch(() => {});

    const botUserRaw = await getBotUsername();
    const botUser = botUserRaw && /^[A-Za-z0-9_]{5,32}$/.test(botUserRaw) ? botUserRaw : null;
    const label = providerRaw === "github_app" ? "github" : providerRaw;
    if (botUser) {
      res.writeHead(302, {
        Location: `https://t.me/${botUser}?start=connected_${label}`,
      });
      return res.end();
    }
    return res.status(200).send(successHtml(label, check.identity));
  } catch (err) {
    console.error("oauth callback error:", err?.name ?? "error");
    return fail(res, providerRaw || "connection", "connection failed — send /connect in Telegram to try again");
  }
}

function fail(res, provider, reason) {
  const botUser = null; // best effort; the HTML page below always works
  void botUser;
  return res.status(200).send(failHtml(provider, reason));
}

function esc(s) {
  return String(s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
}

function successHtml(provider, identity) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Tandem — connected</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;max-width:520px;margin:80px auto;padding:0 24px;text-align:center;color:#1a1a2e}</style>
</head><body><h1>✅ Connected!</h1>
<p><b>${esc(provider)}</b> is now linked${identity ? ` as <b>${esc(identity)}</b>` : ""}.</p>
<p>You can close this page — head back to Telegram and send /connections.</p></body></html>`;
}

function failHtml(provider, reason) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Tandem — failed</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;max-width:520px;margin:80px auto;padding:0 24px;text-align:center;color:#1a1a2e}</style>
</head><body><h1>😕 Connection failed</h1>
<p><b>${esc(provider)}</b>: ${esc(reason)}</p>
<p>Back in Telegram, send /connect to try again.</p></body></html>`;
}
