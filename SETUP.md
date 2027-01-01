# Tandem: Setup Guide

Welcome! This guide walks you through getting Tandem running, step by step.
No prior bot experience needed. Total time: ~10 minutes.

> **Do we have to host Tandem on Render?**
> **No.** Render is one of the four services Tandem *manages for its users*
> (GitHub, Vercel, Cloudflare, Render). Tandem itself can run anywhere:
> your laptop, Railway, Fly.io, a VPS, Vercel (webhook mode), etc.
> This guide recommends **Railway** or **Fly.io** for production because
> they're cheap and always-on - but you can start on your own laptop for free.

> **No card? No local setup?** Perfect - use **Option 1 (Vercel)** or
> **Option 2 (Render)** below. Both deploy straight from GitHub, need no
> credit card, and you never touch a terminal. Oracle Cloud (Option 4)
> needs a card for verification, so skip it for now.

---

## What we're building (roadmap)

| Phase | What | Status |
|---|---|---|
| 1 | Telegram foundation - bot, /start, /help, menus, accounts | ✅ Done |
| 2 | Integration framework - secure connections, encrypted credentials | ✅ Done |
| 3 | GitHub - repos, files, branches, PRs | ✅ Done |
| 4 | Vercel - projects, deployments, domains | ✅ Done |
| 5 | Cloudflare: zones, DNS | Built, off by default. ENABLE_CLOUDFLARE=true registers the real handlers |
| 6 | Render: services, restart | Built, off by default. ENABLE_RENDER=true registers the real handlers |
| 7 | Plain-English phrases: "create a repo called X" | ✅ Done. Deterministic phrase matching, always available as the fallback |
| 8 | Workflows: fixed multi-step recipes | ✅ Done (diagnose, ship-it, site-launch, morning) |
| 9 | Monitoring and notifications | ✅ Done for GitHub events. Digest and notifications are opt in |
| 10 | Production hardening | ✅ Done |
| 11 | Optional LLM layer: free-text requests planned from the action registry | Built, off until you set a provider key (Step 9) |

---

## Step 1: Create your Telegram bot (2 minutes)

1. Open Telegram and search for **@BotFather** (the official bot creator).
2. Send `/newbot`.
3. BotFather asks for a **name** - e.g. `Tandem`.
4. Then a **username** - must end in `bot`, e.g. `tandem_devops_bot`.
5. BotFather replies with a **token** that looks like:
   `123456789:AAE...xyz...`
6. **Copy that token and keep it secret.** It's the password to your bot.
   Never share it or commit it to GitHub.

> Optional: send `/setdescription` and `/setabouttext` to BotFather to
> describe Tandem, and `/setuserpic` to add a profile picture.

## Step 2: Run Tandem on your laptop (3 minutes)

You need [Node.js 20.9+](https://nodejs.org) installed (22 LTS recommended). Then:

```bash
cd Tandem
npm install
cp .env.example .env
```

Open `.env` in any text editor and paste your token:

```
BOT_TOKEN=123456789:AAE...xyz...
BOT_MODE=polling
```

Start the bot:

```bash
npm run dev:bot
```

You should see:

```
🤖 Tandem is live (polling mode)
   Open Telegram and send /start to your bot.
```

## Step 3: Talk to your bot 🎉

1. Open Telegram and search for your bot's username (e.g. `@tandem_devops_bot`).
2. Send `/start`.
3. You should get the welcome message with buttons:
   **Get started · Connect a service · View commands · Help**
4. Try the menu buttons at the bottom, or just type a command.
5. Try `/help`, `/status`, `/profile`, `/connect`.

GitHub and Vercel features are live once you connect them with /connect.
Cloudflare and Render are built but off by default. Setting
ENABLE_CLOUDFLARE=true / ENABLE_RENDER=true (then redeploying) registers
their real command handlers and connect flows; until then they stay
hidden or answer that the provider is switched off on this deployment.
Enabling a flag does not connect any account: each user still connects
their own account(s) in the bot, and no provider credential goes in
environment variables.

**Multiple accounts:** `/connect <provider>` adds one account; run it
again and log in as a different account (or paste that account's token)
to add another. `/connections` lists every account per provider with
the active one marked - tap an account to switch, disconnect removes
only that account. Commands and confirmation prompts always name the
active account they will run against.

> **Keep the terminal running** while you test. Press `Ctrl+C` to stop the bot.
> In polling mode the bot must be running to receive messages.

## Step 4: Put it online 24/7 (pick one - no card, no local needed)

> **No card right now?** Use **Option 1 (Vercel)** or **Option 2 (Render)**.
> Both are free, need no credit card, and deploy straight from GitHub -
> you never install anything or open a terminal. Oracle (Option 4) needs a
> card for verification, so leave it for later.

### Free-plan comparison (checked Nov 2026)

| Host | Card needed? | Free plan | Always-on? | Local setup? |
|---|---|---|---|---|
| **Vercel** ⭐ | ❌ No | Free serverless functions | ⚠️ Wakes on message (webhook) | ❌ None - GitHub deploy |
| **Render** ⭐ | ❌ No | Free web service (512 MB) | ❌ Sleeps after 15 min idle | ❌ None - GitHub deploy |
| **Railway** | ❌ Trial: no card | 30-day trial ($5 credit), then $1/mo | ✅ During trial | ❌ None - GitHub deploy |
| **Your laptop** | ❌ No | $0 forever | ❌ Only while it's on | ✅ Yes (Node.js) |
| **Oracle Cloud** | ✅ Yes (verification) | $0 forever, never sleeps | ✅ Yes | ✅ Yes (SSH) |
| **Fly.io** | ✅ Yes | Small free allowances | ✅ Yes | ✅ Yes (CLI) |

**My recommendation for you (no card, no local):**
1. **Start with Vercel (Option 1)**: free, and it wakes on each message.
2. **Backup: Render (Option 2)**: also free with no card.

### Required environment variables (every production host)

Production fails closed without these. Set all of them on whichever host
you pick, then redeploy:

- `BOT_TOKEN`: from @BotFather (Step 1)
- `NODE_ENV=production` on deployed hosts (Vercel sets its own signal).
  Without it, the fail-closed production checks do not run.
- `BOT_MODE`: `webhook` on Vercel/serverless, `polling` only where a
  process stays alive (laptop, VPS, Railway)
- `TELEGRAM_WEBHOOK_SECRET`: long random secret, min 16 chars
- `ENCRYPTION_KEY`: 64 hex chars, generated outside chat (Step 5)
- `DATABASE_URL`: Neon Postgres (or `UPSTASH_REDIS_REST_URL` +
  `UPSTASH_REDIS_REST_TOKEN` instead)
- `OWNER_TELEGRAM_ID` (preferred) or `OWNER_TELEGRAM_USERNAME`, or
  `TELEGRAM_ALLOWED_USER_IDS`, or explicit `ALLOW_PUBLIC=true`
- `GITHUB_WEBHOOK_SECRET`: long random secret for GitHub webhooks
- `CRON_SECRET`: long random secret for the daily digest cron
- `WEBHOOK_URL`: public HTTPS base URL of the deployment. Required
  outside Vercel. On Vercel the production domain is auto-detected if
  this is empty, but set it explicitly if you use a custom domain.
- Optional: `SETUP_SECRET` (authenticated setup check; falls back to
  `CRON_SECRET`), `ENABLE_CLOUDFLARE=true` / `ENABLE_RENDER=true` (off by
  default), the OAuth variables in Step 7, and the LLM provider keys in
  Step 9 (the LLM layer stays off until one is set).

Full list with comments: `.env.example`.

---

### Option 1: Vercel ⭐ (recommended: no card, no local, free forever)

Tandem runs as a Next.js app on Vercel; the bot webhook is `pages/api/telegram.js`. Telegram
pushes messages to it via webhook - it wakes up, replies, then sleeps.
You never run anything on your computer.

**Prerequisites:** this repo pushed to GitHub + your `BOT_TOKEN` from
@BotFather (Step 1). That's it.

1. Go to **[vercel.com](https://vercel.com)** and sign in (you can use GitHub).
2. Click **Add New → Project**.
3. **Import** this GitHub repo (`Tandem`).
4. Check the settings. `vercel.json` in this repo pins them:
   - Framework Preset: **Next.js** (if the dashboard shows "Other", set
     it to Next.js yourself; the wrong preset breaks production deploys)
   - Build Command: `npm run build` ✅ (already set)
   - Install Command: `npm ci` ✅
5. Click **Environment Variables** and add:
   - `BOT_TOKEN` = your token from @BotFather
   - `BOT_MODE` = `webhook`
   - `TELEGRAM_WEBHOOK_SECRET` = a long random secret (required; unverified deliveries are rejected)
   - `ENCRYPTION_KEY` = 64 hex chars, generated outside chat (see .env.example)
   - `DATABASE_URL` = Neon Postgres connection string (Storage tab)
   - `OWNER_TELEGRAM_ID` = your numeric Telegram ID (or `OWNER_TELEGRAM_USERNAME`,
     or `ALLOW_PUBLIC=true` to open it)
   - `GITHUB_WEBHOOK_SECRET` + `CRON_SECRET` = long random secrets
   - `WEBHOOK_URL` = your production URL (for example
     `https://tandem-xyz.vercel.app`, or your custom domain). If you
     leave it empty, the Vercel production domain is auto-detected.
   - Optional: `SETUP_SECRET`, `ENABLE_CLOUDFLARE`, `ENABLE_RENDER`
     (see the required list above)
6. Click **Deploy**. Wait ~1 minute. Vercel gives you a URL like
   `https://tandem-xyz.vercel.app`.
7. **Verify:** open `https://your-app.vercel.app/api` - you should see
   `{"ok": true, "service": "Tandem", ...}`. The root URL is the landing page.
8. **Test the bot:** open Telegram, find your bot, send `/start`.
   The first message may take 2-3 seconds (cold start). After that it is fast.

> **Warning, Deployment Protection:** if Vercel SSO / Deployment
> Protection covers your production deployment, Telegram webhooks,
> GitHub webhooks, and OAuth callbacks all get blocked by the login
> wall and the bot silently stops answering. In Vercel, open
> **Settings, Deployment Protection** and set protection to preview
> deployments only (or off). Production must be publicly reachable;
> the webhook secrets are what protect it.

> **How it works:** the webhook registers on the first authenticated setup
> request (`GET /api/telegram` with the `x-tandem-setup-secret` header set to
> your `SETUP_SECRET`/`CRON_SECRET`), pointing Telegram at
> `https://your-app.vercel.app/api/telegram` with your webhook secret.

**Updating later:** push code to GitHub → Vercel auto-deploys. Done.

---

### Option 2: Render (no card, no local, free tier sleeps)

Render runs Tandem as a normal web service. Free tier sleeps after 15 min
idle, so use **webhook mode** (Telegram wakes it on each message).

1. Go to **[render.com](https://render.com)** and sign up (no card for free tier).
2. **New → Web Service** → connect this GitHub repo.
3. Settings:
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm start`
   - **Environment:** Node
4. Environment variables: the full required list above, including:
   - `BOT_TOKEN` = your token
   - `BOT_MODE` = `webhook`
   - `WEBHOOK_URL` = your Render URL (e.g. `https://tandem.onrender.com`).
     Render shows this after you create the service; add it, then **Manual Deploy, Redeploy**.
   - `TELEGRAM_WEBHOOK_SECRET`, `ENCRYPTION_KEY`, `DATABASE_URL`,
     `OWNER_TELEGRAM_ID` (or username / `ALLOW_PUBLIC=true`),
     `GITHUB_WEBHOOK_SECRET`, `CRON_SECRET`
5. Click **Create Web Service**. Wait ~2 minutes.
6. Test: open your Render URL in a browser (should load), then send `/start`
   to your bot in Telegram. First message may take ~50 seconds (free tier
   cold start) - that's normal on the free plan.

---

### Option 3: Railway (no card for 30-day trial, no local)

1. Go to **[railway.app](https://railway.app)** and sign up - no card needed for the trial.
2. **New Project → Deploy from GitHub repo** → select this repo.
3. Add the required environment variables listed above (`BOT_TOKEN`,
   `TELEGRAM_WEBHOOK_SECRET`, `ENCRYPTION_KEY`, `DATABASE_URL`,
   `OWNER_TELEGRAM_ID` or equivalent, `GITHUB_WEBHOOK_SECRET`,
   `CRON_SECRET`, `WEBHOOK_URL`).
4. Railway detects `npm start` and runs the bot. Done.
5. Keep `BOT_MODE=polling`: Railway keeps the process alive, so polling works.
6. After the 30-day trial, the free plan is $1/mo. For a proper always-on
   bot, Hobby is $5/mo (includes $5 of usage).

### Option 4: Oracle Cloud Always Free 🏆 (needs a card - do this later)

Best permanent free 24/7 server, but Oracle requires a credit/debit card
for verification. When you have a card ready:

Full walkthrough: **[ORACLE_SETUP.md](./ORACLE_SETUP.md)** - sign up, pick a
region, create the free server, connect via SSH, and run Tandem with PM2.
~30-45 minutes, $0 forever.

### Option 5: Your laptop (free, but you said no local - skip for now)

```bash
npm install
cp .env.example .env   # paste BOT_TOKEN
npm run dev:bot
```

### Option 6: Fly.io (needs a card + CLI - skip for now)

```bash
npm install -g flyctl
fly launch
fly secrets set BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... ENCRYPTION_KEY=... DATABASE_URL=... OWNER_TELEGRAM_ID=... GITHUB_WEBHOOK_SECRET=... CRON_SECRET=... WEBHOOK_URL=... BOT_MODE=polling
fly deploy
```

---

## Step 5: Persistence + vault (2 minutes, no card)

Encrypted credential storage lets Tandem connect GitHub and Vercel (and Cloudflare or Render when their enable flags are on).
Two free additions to your Vercel project - both from the dashboard:

### 1. Persistent storage (Neon Postgres preferred; Upstash Redis also works)

1. Vercel → your Tandem project → **Storage** tab → **Create** → **Neon Postgres**
2. Click **Connect** - Vercel injects `DATABASE_URL` / `POSTGRES_URL` automatically
   (Upstash Redis also works: it injects `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`.)
3. **Redeploy** so the bot picks them up

Production refuses in-memory storage unless `ALLOW_MEMORY_STORAGE=true`
(accounts would reset on every cold start).

### 2. Encryption key (generate it outside chat)

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Add the output as `ENCRYPTION_KEY` in Vercel → Settings → Environment
Variables, then **Redeploy**. Never share this key in chat.

Done. Now `/connect github` (or vercel) works: paste a
provider token, Tandem verifies it against the provider's API, encrypts it
(AES-256-GCM, bound to your user + provider + account) and stores it.
`/connections` lists every connected account and which is active;
`/disconnect` removes one account, the rest stay. Reconnecting the same
account updates its token in place instead of duplicating it.

---

## Step 6: Try it

Say "create a private repo called my-app" in Telegram, then
"deploy my-app to vercel" (production deploys ask you to confirm first,
naming the account). "preview deploy my-app" asks for a preview deploy
instead. Plain English is deterministic phrase matching by default:
exact phrasings run, near misses get a suggested phrasing. If you set
an LLM provider key (Step 9), free text routes to the LLM first and
the deterministic phrases become the fallback.

---

## Step 7: ☀️ Morning checklist (everything the bot needs, ~15 min)

Tandem covers GitHub and Vercel live (Cloudflare and Render behind their
enable flags), deterministic plain-English phrases, workflows, monitoring
and hardening. It runs - it just needs your
credentials. Work through this list when you wake up. The optional LLM
layer is separate and off until you set a key; see Step 9.

### A. Database: Neon Postgres (2 min, free, no card)

1. Vercel → **Storage** → **Create** → **Neon** (Marketplace) → accept the free plan.
2. Pick your Tandem project → it injects `POSTGRES_URL` /
   `POSTGRES_URL_NON_POOLING` automatically. Nothing to paste.
3. That's it - Tandem auto-creates its schema on first request.

### B. GitHub: best: GitHub App (5 min)

1. GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. **Callback URL**: `https://<your-domain>/api/oauth/callback`
   **Setup URL**: same as callback.
3. **Webhook URL**: `https://<your-domain>/api/webhooks/github`
   + pick any webhook secret (save it as `GITHUB_WEBHOOK_SECRET` in Vercel).
4. Permissions: *Contents: RW, Pull requests: RW, Issues: RW, Actions: RW,
   Metadata: R, Administration: RW (for repo webhooks), Webhooks: RW*.
5. Where can it be installed? **Any account** → create → then:
   - Download the **private key (.pem)** → paste contents as `GITHUB_APP_PRIVATE_KEY`
   - Copy **App ID** → `GITHUB_APP_ID`, **App slug** → `GITHUB_APP_SLUG`
   - **Client ID** → `GITHUB_APP_CLIENT_ID`, **Client secret** → `GITHUB_APP_CLIENT_SECRET`
6. Slightly easier alternative (or in addition): a plain **GitHub OAuth app**
   (`OAUTH_GITHUB_CLIENT_ID` / `OAUTH_GITHUB_CLIENT_SECRET`) - one tap connect,
   scopes `repo workflow read:org read:user`.

### C. Vercel OAuth (3 min)

1. vercel.com → **Settings → OAuth Apps → Create**.
2. Redirect URL: `https://<your-domain>/api/oauth/callback`
3. Scopes: deployments (RW), projects (R), env (RW).
4. Copy **Client ID** → `OAUTH_VERCEL_CLIENT_ID`, **Secret** → `OAUTH_VERCEL_CLIENT_SECRET`.
   (Fallback: just paste a Vercel token in the bot - works today.)

### D. Cloudflare (3 min, only with ENABLE_CLOUDFLARE=true)

Set `ENABLE_CLOUDFLARE=true` in the deployment environment and redeploy
first; without it the handlers and connect flow are not registered.

1. dash.cloudflare.com → **My Profile → API Tokens → OAuth Apps → Create**.
2. Redirect URL: `https://<your-domain>/api/oauth/callback`
3. Scopes: `user:read`, `zone:read`, `zone:write`.
4. → `OAUTH_CLOUDFLARE_CLIENT_ID` / `OAUTH_CLOUDFLARE_CLIENT_SECRET`.
   (Fallback: create a scoped API token with the same permissions and paste it in the bot.
   Cache purge and Workers need token permissions covering those features;
   grant the minimum that covers what you actually use.)

### E. Render (1 min, only with ENABLE_RENDER=true)

Set `ENABLE_RENDER=true` in the deployment environment and redeploy
first; without it the handlers and connect flow are not registered.
Render has no OAuth here. Create an API key at
dashboard.render.com, **Account Settings, API Keys**, then paste it into
the bot with `/connect render`. There is no `RENDER_API_KEY` environment
variable; the key is stored encrypted per user and per account like
other tokens. Render keys are full-access for that account (services,
scale, suspend), so connect only accounts you mean Tandem to operate.

### F. Hardening (required in production, not optional)

- `OWNER_TELEGRAM_ID` = your numeric Telegram ID (preferred), or
  `OWNER_TELEGRAM_USERNAME`, or explicit `ALLOW_PUBLIC=true`.
- `CRON_SECRET` = any long random string (protects the daily digest cron
  and, unless `SETUP_SECRET` is set, the setup check).
- `GITHUB_WEBHOOK_SECRET` = the same secret you set on the GitHub App.
- `TELEGRAM_WEBHOOK_SECRET` and `ENCRYPTION_KEY` from the required list
  above.

Then **Redeploy** once. Send the bot `/diagnose` - every line should be green.
`/connect` shows one-tap "Log in with…" buttons for each provider.

---

## Step 8: 🌐 Use your own domain (optional)

Want `<your-custom-domain>` instead of `<your-domain>`? Takes ~5 minutes:

1. Vercel → your project → **Settings → Domains** → add `<your-custom-domain>`
2. At the DNS provider where `<your-domain>` lives, add the record Vercel shows
   (for a subdomain it's `CNAME  tandem  →  cname.vercel-dns.com`)
3. Vercel → **Settings → Environment Variables**: set
   `WEBHOOK_URL=https://<your-custom-domain>` → **Redeploy**

That's it. The bot re-registers its Telegram webhook automatically on the next
deploy, and OAuth callbacks + GitHub webhooks follow the same base URL.

💡 When you create the OAuth apps (Step 7), use
`https://<your-custom-domain>/api/oauth/callback` as the redirect URL so
everything points at the pretty domain from day one. Same for the GitHub App's
webhook URL: `https://<your-custom-domain>/api/webhooks/github`.

---

## Step 9: 🤖 Optional LLM layer (free providers, off until you set a key)

Skip this step and nothing changes: slash commands, buttons, and
deterministic plain-English phrases all work without an LLM. Set a
provider key and free text routes to the LLM first, so you can phrase
requests your own way ("make me a private repo for the landing page
and deploy it to Vercel"). The model only proposes a plan
from Tandem's action registry, limited to your connected accounts and
enabled providers; code validates every step, and anything mutating,
destructive, or multi-step shows the plan and asks you to confirm
first. See [SECURITY.md](./SECURITY.md) for the full safety and
privacy model, including exactly what text the provider sees.

### Get a free key (pick one, or several for failover)

Providers are tried in `LLM_PROVIDER` order (default
`gemini,groq,openrouter,custom`). If one answers with a rate limit
(429) or times out, Tandem fails over to the next provider in the
chain, and finally to deterministic phrase matching. Recommended
setup: **Gemini as primary, Groq as fallback.** Only providers with a
key set (or, for custom, a base URL) take part.

1. **Gemini (recommended primary):** go to
   [aistudio.google.com](https://aistudio.google.com), sign in with a
   Google account, and create an API key. Set it as `GEMINI_API_KEY`.
   The default model is `gemini-2.5-flash-lite`; override it with
   `LLM_MODEL_GEMINI`, or the endpoint with `LLM_BASE_URL_GEMINI`.
2. **Groq (recommended fallback):** go to
   [console.groq.com](https://console.groq.com), sign up, and create
   an API key. Set it as `GROQ_API_KEY`. The default model is
   `openai/gpt-oss-120b`; override it with `LLM_MODEL_GROQ`, or the
   endpoint with `LLM_BASE_URL_GROQ`.
3. **OpenRouter:** go to [openrouter.ai](https://openrouter.ai), sign
   up, and create an API key. Set it as `OPENROUTER_API_KEY`. The
   default model is `openrouter/free`; override it with
   `LLM_MODEL_OPENROUTER`, or the endpoint with
   `LLM_BASE_URL_OPENROUTER`.
4. **Custom (bring your own key):** point `LLM_BASE_URL` at any
   OpenAI-compatible endpoint, set `LLM_MODEL` to the model name, and
   set `LLM_API_KEY` if the endpoint needs one. Self-hosters can point
   this at a local Ollama, in which case no message text leaves their
   machine.

Add the variables wherever the rest of your environment lives (your
local `.env`, or your host's environment settings), then restart or
redeploy. Keys live only in the deployment environment; never paste
them into the bot chat.

### Free tiers (as checked Dec 2026; limits change)

Check your provider console for the current numbers before relying on
these; free tiers change without much notice.

| Provider | Free tier, roughly |
|---|---|
| Gemini Flash-Lite (the default model) | About 500 requests/day |
| Gemini Flash | About 20 requests/day |
| Groq | About 100 requests/day and 200K tokens/day per chat model |
| OpenRouter free models | 50 requests/day, rising to 1000/day after a one-time $10 credit purchase |
| Cerebras | No permanent free tier |

That is why Gemini Flash-Lite is the default primary and Groq the
fallback: together they cover far more requests than one person
normally sends a bot in a day, and failover covers the rest.

### Budgets and commands

- `LLM_DAILY_REQUESTS` (default 100) and `LLM_DAILY_TOKENS` (default
  200000) cap LLM use per user per UTC day, on top of the provider's
  own limits. They are a cost and abuse ceiling, not a target.
- `/ask <request>` sends a request to the LLM explicitly. Plain free
  text does the same when a provider is configured.
- `/llm` shows which providers are configured and your usage against
  the daily budgets. It never shows keys.
- `/forget` clears the short conversation context Tandem keeps for
  follow-up requests.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `BOT_TOKEN is not set` | Create `.env` from `.env.example` and paste your token |
| Bot doesn't reply | Is `npm run dev:bot` still running? Did you message the right bot? |
| `401 Unauthorized` | Token was copied wrong - regenerate one via BotFather `/revoke` |
| Bot replies twice | Another copy of the bot is running somewhere - stop it |
| `npm: command not found` | Install Node.js 20.9+ from nodejs.org |
| LLM never answers / free text only matches exact phrases | No provider key is set, every provider in the chain failed over, or the daily budget is used up. Check `/llm`, then your keys and the provider console |
