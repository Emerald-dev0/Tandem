/** Tandem health check — GET /api */
export default function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "GET only" });
  res.status(200).json({
    ok: true,
    service: "Tandem",
    tagline: "Your entire stack. One conversation.",
    status: "alive",
    docs: "Open Telegram and send /start to your bot.",
  });
}
