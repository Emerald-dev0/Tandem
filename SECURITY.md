# Tandem: Security Model

## Credential handling

- **Encryption at rest.** Every provider token is encrypted with AES-256-GCM
  (`ENCRYPTION_KEY`, 32 random bytes) before it touches storage, bound with
  AAD to the owning Telegram user and provider so ciphertext cannot be
  transplanted between accounts. Decryption happens only inside a provider
  call, in memory.
- **Generate `ENCRYPTION_KEY` outside chat** and store it only in the
  deployment environment. The bot's key-generation button is owner-only and
  private-chat-only; a key seen by anyone else must not be used.
- **Never echoed.** Tokens are never written back to chat. Suspected secret
  pastes are deleted where possible and warned about, never processed or
  repeated. Token intake only starts after the user taps "paste a token",
  expires after 10 minutes, and if the token message cannot be deleted the
  token is **not** saved.
- **Env values** are collected the same way (`/env set <project> <key>` asks
  privately); values in slash commands are refused.
- **Revoke any time.** `/disconnect <provider>` deletes the encrypted record
  after confirmation. Rotating the token at the provider is also safe.

## Access control

- **Private chats only.** Group/channel updates are dropped: tokens,
  confirmations and provider data must never land in a group.
- Production fails closed unless `OWNER_TELEGRAM_ID`,
  `OWNER_TELEGRAM_USERNAME`, `TELEGRAM_ALLOWED_USER_IDS`, or explicit
  `ALLOW_PUBLIC=true` is set. Prefer the immutable numeric ID; usernames can
  change hands.
- Confirmations are persisted server-side (action arguments encrypted),
  bound to the requesting user and chat, expire in 10 minutes, and run at
  most once, on any serverless instance. Repository and project deletion
  use type-to-confirm: the user must type the exact name. Pending input
  flows (token paste, env value, type-to-confirm) also expire in
  10 minutes and can be dropped with /cancel.

## OAuth / permissions

- Preferred connect path is OAuth / GitHub-App login:
  - GitHub OAuth: `repo workflow read:org read:user` (broad; the GitHub App
    install limited to chosen repos is preferred). Repo deletion via a PAT
    also needs `delete_repo`.
  - GitHub App: user authorization is required during installation, and the
    installation is bound only if it belongs to that GitHub user.
  - Vercel: scopes are whatever the OAuth app is configured with.
  - Cloudflare: `user:read zone:read zone:write` (off by default;
    `ENABLE_CLOUDFLARE=true` registers its handlers and connect flow).
  - Render: account API key, pasted per user (off by default;
    `ENABLE_RENDER=true` registers its handlers and connect flow).
- OAuth state is a 128-bit single-use nonce, stored hashed, 15-minute TTL,
  bound to one provider, consumed atomically. No state, no callback.
- PKCE is not yet implemented; the confidential client secret plus
  single-use state is the current defence. Treat connect links as secrets.

## Transport & endpoints

- `POST /api/telegram` verifies `x-telegram-bot-api-secret-token`
  timing-safely before parsing; production without
  `TELEGRAM_WEBHOOK_SECRET` refuses deliveries. Update IDs are claimed
  before handling so concurrent retries cannot both execute; if handling
  fails, the claim is released and Telegram's retry runs the update
  again. A handler that failed partway may therefore repeat side
  effects that already happened. That trade is deliberate: retrying is
  safer than silently losing the update. Public `GET /api/telegram`
  returns only a minimal health body; setup and diagnostics need the
  `x-tandem-setup-secret` header (`SETUP_SECRET`, falling back to
  `CRON_SECRET`).
- `/api/webhooks/github` requires `GITHUB_WEBHOOK_SECRET` and verifies
  `X-Hub-Signature-256`; unsigned deliveries are rejected and delivery IDs
  are deduplicated.
- `/api/cron/digest` requires `Authorization: Bearer ${CRON_SECRET}`
  (timing-safe compare, GET/POST only).
- Provider tokens are sent only in `Authorization` headers to an allowlist
  of provider HTTPS hosts. Error responses to callers are generic; logs do
  not include message or token contents.

## Destructive operations

- Production deploys/restores/promotes, deletions, env/domain/DNS writes,
  workflow triggers, service creation and connection removal require a
  confirmation from the same user in the same private chat. The ship-it
  and site-launch workflows show their full plan and ask before step 1;
  they do not bypass the confirmations their steps would need alone.
  Repository and project deletion require typing the exact name. Small
  reversible writes (star, fork, comments, reopen) run without asking.
- Rate limits: 15 messages / 10 s per user, 45 provider calls / min,
  6 destructive confirmations / min. Limits are per warm serverless
  instance, not global across instances.

## Known limits

- Rate limits are per warm serverless instance (above), not global.
- Expired OAuth states, confirmations, pending flows, and old dedup keys
  are cleaned up opportunistically on the authorized setup/health path,
  with a bounded scan. Expiry is always enforced again on read, so a
  missed cleanup never makes an expired item usable.
- No PKCE yet (above). No key-rotation path for `ENCRYPTION_KEY` yet:
  rotating it makes stored connections unreadable, so users must reconnect.

## Reporting

Found a security issue? Open a GitHub issue on this repository (or contact the
maintainer directly) - please don't post exploit details publicly.
