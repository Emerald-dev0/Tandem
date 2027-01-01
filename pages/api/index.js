/**
 * Tandem health check: GET /api
 *
 * Honest scope: this only proves the web process responds. It does not
 * check the bot token, webhook registration, storage, or provider
 * connections. Use the authorized GET /api/telegram setup check for that.
 */
import { VERSION } from "../../dist/version.js";

export default function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "GET only" });
  res.status(200).json({
    ok: true,
    service: "Tandem",
    version: VERSION,
    tagline: "Your entire stack. One conversation.",
    status: "alive",
    checks: "web process only; bot, webhook, and storage not verified here",
    docs: "Open Telegram and send /start to your bot.",
  });
}
