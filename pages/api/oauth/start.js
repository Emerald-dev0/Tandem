/**
 * OAuth entry point: GET /api/oauth/start?provider=github&state=abc123
 *
 * Validates the state nonce the bot created, then 302s to the provider's
 * consent screen (or the GitHub App install page). Error pages link back
 * to the bot itself (t.me/<botusername>) when the username is known.
 */

import { buildAuthorizeUrl, storageProvider, oauthBinding } from "../../../dist/oauth.js";
import { peekOAuthState, getBotUsername } from "../../../dist/store.js";
import { providerEnabled } from "../../../dist/config.js";

const VALID = new Set(["github", "github_app", "vercel", "cloudflare"]);

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "GET only" });

  try {
    const provider = String(req.query?.provider ?? "");
    const state = String(req.query?.state ?? "");
    if (!VALID.has(provider) || !state) {
      return res.status(400).send(html("Missing or unknown provider. Send /connect again in Telegram.", await botUsername()));
    }

    // Peek only: start must not consume the state or extend its TTL.
    // The provider AND the account binding (add vs replace <accountId>)
    // live in the state record the bot minted, never in the query string:
    // editing this link cannot redirect the connect onto another account.
    // A malformed binding (e.g. replace with no accountId) fails here
    // instead of reaching the provider consent screen.
    const existing = await peekOAuthState(state);
    if (
      !existing ||
      existing.provider !== provider ||
      !oauthBinding(existing) ||
      !providerEnabled(storageProvider(provider))
    ) {
      return res
        .status(400)
        .send(html("This connect link expired or was already used. Send /connect again in Telegram.", await botUsername()));
    }

    const url = buildAuthorizeUrl(provider, state);
    res.writeHead(302, { Location: url });
    return res.end();
  } catch (err) {
    console.error("oauth start error:", err?.name ?? "error");
    return res.status(500).send(html("Something went wrong. Send /connect again in Telegram.", await botUsername()));
  }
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

function esc(s) {
  return String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
}

function html(msg, botUser) {
  const href = botUser ? `https://t.me/${botUser}` : "https://t.me";
  const label = botUser ? `Back to @${botUser}` : "Back to Telegram";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Tandem</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;max-width:520px;margin:80px auto;padding:0 24px;text-align:center;color:#1a1a2e}</style>
</head><body><h1>🤖 Tandem</h1><p>${esc(msg)}</p>
<p><a href="${esc(href)}">${esc(label)}</a></p></body></html>`;
}
