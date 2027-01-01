/**
 * Vercel serverless entry point for Tandem.
 *
 * POST /api/telegram — Telegram webhook. The secret token header is
 * verified timing-safely before anything is parsed or handled; without
 * a configured secret in production the endpoint fails closed. Forged
 * updates must never reach the bot: from.id in a payload is not identity
 * unless Telegram signed the delivery with our secret.
 *
 * GET /api/telegram — minimal public health. Setup/diagnostics only with
 * the x-tandem-setup-secret header (SETUP_SECRET or CRON_SECRET).
 */

import { createBot, registerCommands } from "../../dist/bot.js";
import { config as appConfig, productionConfigProblems } from "../../dist/config.js";
import { setBotUsername } from "../../dist/store.js";
import { getStorage } from "../../dist/storage.js";
import { timingSafeEqualStr } from "../../dist/vault.js";

const WEBHOOK_PATH = "/api/telegram";
const MAX_BODY_BYTES = 1_000_000;

let readyPromise = null;

function getWebhookUrl() {
  const clean = (u) => u.replace(/\/+$/, "").replace(/\/api\/telegram$/, "");
  if (appConfig.webhookUrl) return clean(appConfig.webhookUrl);
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL)
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  // Never derive from VERCEL_URL: a preview deployment must not be able
  // to repoint the production bot webhook at itself.
  return "";
}

async function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const problems = productionConfigProblems();
      if (problems.length) throw new Error(`Missing production config: ${problems.join(", ")}`);
      if (!appConfig.botToken) throw new Error("BOT_TOKEN is not set.");
      const bot = createBot();
      const me = await bot.telegram.getMe();
      bot.botInfo = me;
      await setBotUsername(me.username).catch(() => {});
      await registerCommands(bot);
      const webhookUrl = getWebhookUrl();
      if (webhookUrl) {
        await bot.telegram.setWebhook(`${webhookUrl}${WEBHOOK_PATH}`, {
          secret_token: appConfig.webhookSecret || undefined,
        });
      }
      return { bot, info: { bot: `@${me.username}`, webhook: webhookUrl ? "registered" : "not registered (no WEBHOOK_URL)" } };
    })().catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

async function readRaw(req) {
  if (req.body != null) {
    const body = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body);
    if (body.length > MAX_BODY_BYTES) throw Object.assign(new Error("too large"), { status: 413 });
    return body;
  }
  let raw = "";
  for await (const chunk of req) {
    raw += String(chunk);
    if (raw.length > MAX_BODY_BYTES) throw Object.assign(new Error("too large"), { status: 413 });
  }
  return raw;
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method === "GET") {
    const setupSecret = req.headers["x-tandem-setup-secret"] ?? "";
    const authorized =
      appConfig.setupSecret && timingSafeEqualStr(String(setupSecret), appConfig.setupSecret);
    if (!authorized) {
      return res.status(200).json({ ok: true, service: "Tandem", status: "alive" });
    }
    try {
      const { bot, info } = await ensureReady();
      let telegram = null;
      try {
        const wi = await bot.telegram.getWebhookInfo();
        telegram = {
          pending_update_count: wi.pending_update_count,
          last_error_date: wi.last_error_date ? new Date(wi.last_error_date * 1000).toISOString() : null,
          last_error_message: wi.last_error_message ?? null,
        };
      } catch { /* diagnostics only */ }
      return res.status(200).json({ ok: true, service: "Tandem", status: "alive", version: "0.4.1", ...info, telegram });
    } catch (err) {
      console.error("Tandem setup error:", err?.name ?? "error");
      return res.status(500).json({ ok: false, service: "Tandem", error: "setup failed; check server logs and production config" });
    }
  }

  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST only" });

  // Verify Telegram's secret before parsing or handling anything.
  const secret = appConfig.webhookSecret;
  if (appConfig.isProduction && !secret) {
    console.error("Tandem: TELEGRAM_WEBHOOK_SECRET is not set; refusing webhook deliveries.");
    return res.status(500).json({ ok: false, error: "webhook secret not configured" });
  }
  if (secret) {
    const header = req.headers["x-telegram-bot-api-secret-token"] ?? "";
    if (!timingSafeEqualStr(String(header), secret)) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }
  }

  try {
    const raw = await readRaw(req);
    let update;
    try {
      update = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return res.status(400).json({ ok: false, error: "bad json" });
    }
    // Dedup Telegram retries: one update_id executes at most once.
    if (update?.update_id != null) {
      const won = await getStorage().setNx(`tandem:update:${update.update_id}`, "1").catch(() => true);
      if (!won) return res.status(200).json({ ok: true, duplicate: true });
    }
    const { bot } = await ensureReady();
    await bot.handleUpdate(update);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Tandem update error:", err?.name ?? "error");
    if (!res.headersSent) {
      return res.status(err?.status ?? 500).json({ ok: false, error: "update failed" });
    }
  }
}
