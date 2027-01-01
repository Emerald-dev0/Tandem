![Tandem: your dev stack, one chat. A Telegram conversation showing a deploy plan waiting for confirmation.](docs/assets/hero.svg)

# Tandem

**Your entire stack. One conversation.**

Tandem is a Telegram bot for developer operations. Create repositories,
deploy applications, and manage infrastructure through slash commands,
buttons, and plain English, powered by real provider APIs.

> Honest scope: the LLM layer is optional and off until you set a
> provider key. Without one, plain-English input is deterministic
> phrase matching (exact phrasings run, near misses get a suggested
> phrasing). With one, the model only proposes a plan from Tandem's
> action registry; code validates every step, and anything mutating,
> destructive, or multi-step still needs your confirmation. Workflows
> are fixed recipes, not generated plans. What Tandem does run, it
> runs through your authorized integrations and reports what actually
> happened.

## What works today

- **GitHub** - repos, files, branches, PRs, issues, releases, Actions,
  search, stars, forks, watches/alerts (OAuth, GitHub App install, or PAT).
- **Vercel** - projects, production deploys, deployments, env vars, domains,
  logs, promote/cancel (OAuth or token).
- **Plain-English phrases** - deterministic matching, always available.
  Exact phrasings like "create a private repo called my-app" and "deploy
  my-app to vercel" run; anything else gets a suggestion or nothing.
- **Optional LLM layer** - off until you set a provider key. Free text
  then routes to the LLM first, with a free-provider failover chain
  (Gemini, Groq, OpenRouter, or your own OpenAI-compatible endpoint)
  and deterministic phrases as the fallback. The model proposes plans
  from the action registry only; see "Optional LLM layer" below.
- **Workflows and monitoring** - fixed recipes (diagnose, ship-it,
  site-launch, morning brief), activity feed, GitHub watches and alerts,
  daily digest (08:00 UTC, opt in).
- **Multiple accounts per provider** - connect two GitHub or Vercel
  accounts, see them labelled in `/connections`, tap to switch which
  one is active. Commands, prompts and audit entries name the active
  account, and a confirmation refuses to run if you switched accounts
  after it was asked.
- **Cloudflare and Render** are built but off by default. Setting
  `ENABLE_CLOUDFLARE=true` / `ENABLE_RENDER=true` registers their real
  handlers (zones, DNS, cache purge and Workers; services, restart,
  scale, suspend/resume, logs) and their connect flows. Until then
  their commands stay hidden or answer that the provider is switched
  off on this deployment. They have had less live testing than GitHub
  and Vercel, so enable them only when you mean it.

Destructive and production actions ask first: an inline-button
confirmation from the same user in the same private chat, including the
ship-it and site-launch workflows, which show their full plan before
step 1. Repository and project deletion need you to type the exact name.
Confirmations are stored server-side, single-use, expire in
10 minutes, and are bound to the account shown in the prompt: switch
accounts before tapping Confirm and the action is refused, not
rerouted. Small reversible writes (for example unstar) run straight
away; public writes asked in plain English (star, fork, comments)
confirm through the echo first.

## Multiple accounts

`/connect <provider>` adds an account; run it again to add another
(login as the other account, or paste its token). `/connections`
lists every account per provider with the active one marked: tap an
account to make it active, or disconnect just that account. There is
no merging: each account keeps its own encrypted token (and, for
Vercel, its own team scope), and switching only changes which account
later commands target.

## Optional LLM layer

Set one provider key and free text routes to the LLM first; leave all
keys unset and nothing changes. Providers are tried in `LLM_PROVIDER`
order (default `gemini,groq,openrouter,custom`), and a rate limit
(429) or timeout fails over to the next provider, then to
deterministic phrase matching. The free tiers are enough for normal
use: Gemini as primary and Groq as fallback is the recommended setup,
and a custom endpoint can point at any OpenAI-compatible API,
including a local Ollama, so nothing leaves your machine. Per-user
daily budgets (`LLM_DAILY_REQUESTS`, default 100, and
`LLM_DAILY_TOKENS`, default 200000, per UTC day) cap cost and abuse.
Commands: `/ask` sends a request to the LLM, `/llm` shows status and
usage (never keys), and `/forget` clears the short conversation
context.

The model never runs anything itself. It proposes a plan using only
actions from Tandem's registry, limited to your connected accounts
and enabled providers, and code validates every step. A read-only
single step may run directly; anything mutating, destructive, or
multi-step shows the plan with account labels and needs your
confirmation, and execution reuses the existing handlers and their
confirmations. Provider tokens and secrets are never sent to the
model, but your message text, the short conversation context, account
labels, and resource names in the request are: the provider sees that
text. Setup steps and free-tier details are in
[SETUP.md](./SETUP.md); the full safety and privacy model is in
[SECURITY.md](./SECURITY.md).

## Quick start (local bot)

New here? Start with **[SETUP.md](./SETUP.md)**.

```bash
npm install
cp .env.example .env   # paste your BOT_TOKEN from @BotFather, BOT_MODE=polling
npm run dev:bot        # the Telegram bot (polling)
```

Then open Telegram, find your bot, and send `/start`.

`npm run dev` starts the Next.js landing site instead. The API routes under
`pages/api/` import the compiled bot from `dist/`, so run `npm run build:bot`
first if you exercise them locally.

## Checks

```bash
npm run typecheck   # bot (src/) + web (app/components/lib)
npm test            # regression tests (node:test, builds dist/ first)
npm run simulate    # stubbed Telegram/provider simulation, isolated env
npm run build       # tsc (bot) + next build (site + API routes)
```

## Where does Tandem run?

Anywhere Node 20.9+ runs: your laptop, Railway, Fly.io, a VPS, Vercel
(webhook mode), or Render. Render is one of the services Tandem *manages*,
not a requirement for hosting Tandem itself. See SETUP.md Step 4.

Production fails closed (set `NODE_ENV=production` on deployed hosts;
Vercel is detected automatically). Required: `BOT_TOKEN`, `BOT_MODE`,
`TELEGRAM_WEBHOOK_SECRET`, `ENCRYPTION_KEY`, `DATABASE_URL` (or Upstash
Redis), an HTTPS `WEBHOOK_URL` (on Vercel the production domain is
auto-detected if it is empty, but set it explicitly for a custom
domain), an owner/allowlist (`OWNER_TELEGRAM_ID`,
`OWNER_TELEGRAM_USERNAME`, or `TELEGRAM_ALLOWED_USER_IDS`, or explicit
`ALLOW_PUBLIC=true`), `GITHUB_WEBHOOK_SECRET`, and `CRON_SECRET`.
`SETUP_SECRET` is optional and falls back to `CRON_SECRET`. Without the
required values the webhook refuses to serve. See `.env.example`,
[SETUP.md](./SETUP.md), and [SECURITY.md](./SECURITY.md).

## Roadmap, honestly

"Literally everything" would be a lie, so here is the actual scope:
the action registry in `src/actions.ts` is the catalogue of what
Tandem can do (repos/PRs/issues/Actions, projects/deploys/preview
deploys/env/domains, zones/DNS/Workers, services/scale/logs,
workflows, monitoring, multi-account switching). Provider billing,
org administration and most provider settings are not in it.
Cloudflare and Render sit behind their enable flags until they have
had the same live testing as GitHub and Vercel. Monitoring covers
GitHub events only. The optional LLM layer plans only within that
registry (one declarative source of truth): it cannot invent actions,
accounts, or providers, and ambiguous requests should get a
clarification question rather than a guess. With no key set, plain
English is deterministic phrase matching, and an unrecognized phrase
gets a suggestion or nothing.

## Architecture

![System architecture: Telegram talks to Tandem on Vercel through a secret-verified webhook; Tandem calls GitHub, Vercel, Cloudflare and Render APIs; the LLM chain only plans; state lives in Neon Postgres or Upstash Redis with an AES-256-GCM token vault.](docs/assets/architecture.svg)

![Request flow: message, access gate, slash command, phrase match or LLM plan, code validation, confirmation before anything mutating, execution on the active account, honest result in chat.](docs/assets/request-flow.svg)

![Security model: AES-256-GCM vault bound to user, provider and account; one encrypted token per account; single-use confirmations bound to the account; user isolation; audit log names accounts, never tokens.](docs/assets/security.svg)

## Tech stack

- **Runtime:** Node.js 20.9+ / TypeScript
- **Telegram:** Telegraf (Bot API), private chats only
- **Web:** Next.js 16 landing site + API routes
- **Storage:** Neon Postgres or Upstash Redis as the system of record
- **Vault:** AES-256-GCM with per-user/provider/account AAD for provider tokens
