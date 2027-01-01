/**
 * Daily digest cron — GET/POST /api/cron/digest
 *
 * Vercel calls this on a schedule (daily — the Hobby plan maximum) with
 * Authorization: Bearer ${CRON_SECRET}. Each user who enabled digests gets
 * a summary of the last 24 hours.
 */

import { timingSafeEqualStr } from "../../../dist/vault.js";
import {
  listUserIds,
  getSettings,
  listActivity,
  listWatches,
  listTasks,
  getBotUsername,
} from "../../../dist/store.js";

function esc(s) {
  return String(s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
}

/** Returns true only when Telegram accepted the message. */
async function send(userId, text) {
  if (!process.env.BOT_TOKEN) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: userId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await res.json().catch(() => null);
    return res.ok && body?.ok !== false;
  } catch (err) {
    console.error("digest send failed:", err.message);
    return false;
  }
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST")
    return res.status(405).json({ ok: false, error: "GET or POST only" });
  const auth = String(req.headers.authorization ?? "");
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret || !timingSafeEqualStr(auth, `Bearer ${secret}`)) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }

  try {
    const users = await listUserIds();
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    for (const userId of users) {
      const settings = await getSettings(userId);
      // The digest respects both switches: digest on AND notifications on.
      if (!settings.digestEnabled || !settings.notificationsEnabled) {
        skipped++;
        continue;
      }

      const since = Date.now() - 24 * 3600 * 1000;
      // Fetch well past the display count, then filter to 24h —
      // fetching 20 first undercounted busy days.
      const fetched = await listActivity(userId, 200);
      const activity = fetched.filter((a) => new Date(a.createdAt).getTime() >= since);
      const activityCapped = fetched.length >= 200 && activity.length >= 200;
      const watches = await listWatches(userId);
      const tasks = (await listTasks(userId, 20)).filter(
        (t) => new Date(t.updatedAt).getTime() >= since
      );

      const lines = [
        `☀️ <b>Tandem daily digest</b>`,
        ``,
        `Activity (24h): ${activityCapped ? "at least " : ""}${activity.length}`,
        ...activity.slice(0, 6).map((a) => `• ${esc(a.action)}${a.detail ? ` — ${esc(a.detail.slice(0, 70))}` : ""}`),
        activity.length === 0 ? `• quiet day — no provider events` : ``,
        ``,
        `Watches: ${watches.length ? watches.map((w) => esc(w.repo)).join(", ") : "none"}`,
        tasks.length
          ? `Workflows: ${tasks
              .map((t) => {
                const stuck =
                  t.status === "running" && Date.now() - new Date(t.updatedAt).getTime() > 15 * 60 * 1000;
                return `${esc(t.workflow)} ${stuck ? "stuck" : esc(t.status)}`;
              })
              .join(", ")}`
          : ``,
        ``,
        `Send /activity for the full log.`,
      ];

      // Count only successful Telegram sends.
      if (await send(userId, lines.filter((l) => l !== "").join("\n"))) sent++;
      else failed++;
    }
    return res.status(200).json({ ok: true, sent, failed, skipped });
  } catch (err) {
    console.error("digest error:", err?.name ?? "error");
    return res.status(500).json({ ok: false, error: "digest failed" });
  }
}
