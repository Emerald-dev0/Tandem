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
- **Cloudflare and Render** are built but off by default. Setting
  `ENABLE_CLOUDFLARE=true` / `ENABLE_RENDER=true` registers their real
  handlers (zones and DNS; services and restart) and their connect
  flows. Until then their commands and buttons stay hidden or answer
  "coming soon". They have had less live testing than GitHub and Vercel,
  so enable them only when you mean it.

Destructive and production actions ask first: an inline-button
confirmation from the same user in the same private chat, including the
ship-it and site-launch workflows, which show their full plan before
step 1. Repository and project deletion need you to type the exact name.
Confirmations are stored server-side, single-use, and expire in
10 minutes. Small reversible writes (for example star, fork, comments)
run straight away.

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

GitHub and Vercel are the product today: broad GitHub coverage, narrow
production-only Vercel (no preview deploys). Cloudflare and Render sit
behind their enable flags until they have had the same live testing.
Monitoring covers GitHub events only. There is no LLM, no generated
planning, and no promise of either on a date.

## Tech stack

- **Runtime:** Node.js 20.9+ / TypeScript
- **Telegram:** Telegraf (Bot API), private chats only
- **Web:** Next.js 16 landing site + API routes
- **Storage:** Neon Postgres or Upstash Redis as the system of record
- **Vault:** AES-256-GCM with per-user/provider AAD for provider tokens
