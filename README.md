# Tandem

**Your entire stack. One conversation.**

Tandem is a Telegram-native developer operations platform. Create repositories,
deploy applications, and manage infrastructure through natural language and
interactive Telegram commands, powered by real provider APIs.

> Tandem is not a notification bot. It is not simply an AI assistant.
> It is an **execution platform**: you describe the outcome, Tandem plans the
> operations, executes them through authorized integrations, and reports what
> actually happened.

## What works today

- **GitHub** — repos, files, branches, PRs, issues, releases, Actions,
  search, stars, forks, watches/alerts (OAuth, GitHub App install, or PAT).
- **Vercel** — projects, production deploys, deployments, env vars, domains,
  logs, promote/cancel (OAuth or token).
- **Natural language** — deterministic phrases like "create a private repo
  called my-app" and "deploy my-app to vercel".
- **Workflows & monitoring** — diagnose, ship-it, morning brief, activity
  feed, watches, alerts, daily digest (08:00 UTC).
- **Cloudflare and Render** code exists but is held back for launch focus.
  Enable with `ENABLE_CLOUDFLARE=true` / `ENABLE_RENDER=true` only when you
  mean it; commands return "coming soon" until then.

Destructive and production actions ask for an inline-button confirmation
from the same user in the same private chat before they run.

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
npm test            # security regression tests (node:test)
npm run simulate    # stubbed Telegram/provider simulation, isolated env
npm run build       # tsc (bot) + next build (site + API routes)
```

## Where does Tandem run?

Anywhere Node 20.9+ runs: your laptop, Railway, Fly.io, a VPS, Vercel
(webhook mode), or Render. Render is one of the services Tandem *manages*,
not a requirement for hosting Tandem itself. See SETUP.md Step 4.

Production fails closed: without `BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`,
`ENCRYPTION_KEY`, a database, an HTTPS `WEBHOOK_URL`, and an owner/allowlist
(or explicit `ALLOW_PUBLIC=true`), the webhook refuses to serve. See
`.env.example` and [SECURITY.md](./SECURITY.md).

## Tech stack

- **Runtime:** Node.js 20.9+ / TypeScript
- **Telegram:** Telegraf (Bot API), private chats only
- **Web:** Next.js 16 landing site + API routes
- **Storage:** Neon Postgres (system of record); Upstash Redis optional
- **Vault:** AES-256-GCM with per-user/provider AAD for provider tokens
