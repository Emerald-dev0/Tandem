# Tandem

**Your entire stack. One conversation.**

Tandem is a Telegram bot for developer operations. Create repositories,
deploy applications, and manage infrastructure through slash commands,
buttons, and a fixed set of plain-English phrases, powered by real
provider APIs.

> Honest scope: there is no LLM and no planner. Plain-English input is
> deterministic phrase matching (exact phrasings run, near misses get a
> suggested phrasing), and workflows are fixed recipes, not generated
> plans. What Tandem does run, it runs through your authorized
> integrations and reports what actually happened.

## What works today

- **GitHub** - repos, files, branches, PRs, issues, releases, Actions,
  search, stars, forks, watches/alerts (OAuth, GitHub App install, or PAT).
- **Vercel** - projects, production deploys, deployments, env vars, domains,
  logs, promote/cancel (OAuth or token).
- **Plain-English phrases** - deterministic matching, not an LLM. Exact
  phrasings like "create a private repo called my-app" and "deploy my-app
  to vercel" run; anything else gets a suggestion or nothing.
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
GitHub events only. There is no LLM and no generated planning: plain
English is deterministic phrase matching, the registry is
LLM-readiness (one declarative source of truth), and an unrecognized
phrase gets a suggestion or nothing, never a guess.

## Tech stack

- **Runtime:** Node.js 20.9+ / TypeScript
- **Telegram:** Telegraf (Bot API), private chats only
- **Web:** Next.js 16 landing site + API routes
- **Storage:** Neon Postgres or Upstash Redis as the system of record
- **Vault:** AES-256-GCM with per-user/provider/account AAD for provider tokens
