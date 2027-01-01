# Tandem: Security Model

## Credential handling

- **Encryption at rest.** Every provider token is encrypted with AES-256-GCM
  (`ENCRYPTION_KEY`, 32 random bytes) before it touches storage, bound with
  AAD to `user:provider:accountId` so ciphertext cannot be transplanted
  between users, providers, or accounts of the same provider. (Rows written
  before multi-account support fall back to the older `user:provider` AAD
  on read and are rewritten with the account-bound AAD on reconnect.)
  Decryption happens only inside a provider call, in memory.
- **Multi-account model.** Each provider can hold several accounts per
  Telegram user. Every account has its own encrypted token, label (usually
  the provider identity, not a secret) and, for Vercel, its own team scope.
  Exactly one account per provider is *active*; commands run against the
  active account, and screens/prompts name it. Disconnecting removes one
  account only. Accounts of one Telegram user are never visible to another:
  every store read is keyed by the requesting user, and account ids are
  only meaningful inside that user's record.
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
- **Revoke any time.** `/disconnect <provider>` deletes one account's
  encrypted record after confirmation (other accounts stay). That deletes
  Tandem's copy only; to kill the credential itself, also revoke it at the
  provider. Rotating the token at the provider is also safe.
- **Redaction.** Provider error text, audit details and workflow step
  errors pass through a secret-redaction filter (known token shapes,
  `Bearer …`, labelled `token=`/`secret=` values, bot tokens, private
  keys) before they reach chat or storage. Audit entries record provider
  and account *label*, never a token. Redaction is a safety net, not a
  guarantee: a novel secret format echoed by a provider could slip past
  the patterns, which is why tokens are never put in messages by design.

## Access control

- **Private chats only.** Group/channel updates are dropped: tokens,
  confirmations and provider data must never land in a group.
- Production fails closed unless `OWNER_TELEGRAM_ID`,
  `OWNER_TELEGRAM_USERNAME`, `TELEGRAM_ALLOWED_USER_IDS`, or explicit
  `ALLOW_PUBLIC=true` is set. Prefer the immutable numeric ID; usernames can
  change hands.
- Confirmations are persisted server-side (action arguments encrypted),
  bound to the requesting user and chat, expire in 10 minutes, and run at
  most once, on any serverless instance. They are also bound to the
  provider account they were asked against (provider + account id +
  label in the descriptor, shown in the prompt): at execution the active
  account must still be that account, otherwise the action is refused
  with a message naming both accounts instead of running against
  whichever account is active now. The same binding covers
  type-to-confirm (repository/project deletion: type the exact name) and
  multi-provider workflows, which re-check every required provider's
  account before step 1. Pending input flows (token paste, env value,
  type-to-confirm) also expire in 10 minutes and can be dropped with
  /cancel.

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
    Features beyond zones/DNS (cache purge, Workers) need a token whose
    permissions cover them; grant the minimum that covers what you use.
  - Render: account API key, pasted per user and per account (off by
    default; `ENABLE_RENDER=true` registers its handlers and connect
    flow). Render keys are full-access for that account, so connect
    only accounts you mean Tandem to operate.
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
  Repository and project deletion require typing the exact name. Public
  writes reached by plain English (star, fork, PR/issue comments) ask
  through the dispatcher echo first; a few small reversible writes
  (unstar, reopen) run without asking. Every confirmation prompt names
  the account it will run against.
- Rate limits: 15 messages / 10 s per user, 45 provider calls / min,
  6 destructive confirmations / min. The destructive bucket is keyed
  user + provider + account where the account is known, so one account
  hitting its limit does not lock another, and no account gets more
  than the per-account limit. Limits are per warm serverless instance,
  not global across instances.

## What is NOT protected

- **Your Telegram account is the master key.** Anyone who can send
  messages as you in the private chat can use every connected account,
  switch the active account, and confirm destructive actions. Tandem
  cannot distinguish you from a hijacked session; Telegram 2FA matters.
- **`ENCRYPTION_KEY` compromise decrypts everything.** All accounts of
  all users share the one deployment key; AAD stops transplanting
  ciphertext between accounts, it does not limit damage if the key and
  the database both leak. There is no per-user key and no rotation path
  yet (rotating makes stored connections unreadable; users reconnect).
- **Provider token scope is whatever you granted.** A broad GitHub PAT
  or full-access Render key can do far more than Tandem's commands;
  Tandem's confirmations do not shrink what the credential itself can
  do if it leaks elsewhere. Prefer OAuth/GitHub-App installs and
  least-privilege tokens.
- **Labels and identities are not secret.** Account labels, repo names,
  deployment ids and audit history are shown in chat and stored in
  plain text. Do not put secrets in labels, descriptions or commit
  messages.
- **"Everything" is a registry, not literally everything.** The action
  registry (`src/actions.ts`) lists what Tandem can do; anything not in
  it (provider billing, org admin, most provider settings) is out of
  scope. There is no LLM: plain English is deterministic phrase
  matching, and an unrecognized phrase does nothing rather than guess.
- **Confirmations prove a tap, not intent.** They bind user, chat,
  account and a 10-minute window; they cannot tell a mistaken tap from
  a deliberate one. Type-to-confirm exists for the irreversible deletes.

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
