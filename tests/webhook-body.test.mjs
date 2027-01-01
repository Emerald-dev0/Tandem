// Webhook body regression: Next.js pre-parsing req.body into an object
// made readRaw produce "[object Object]", JSON.parse failed, and every
// real Telegram update got 400 Bad Request (bot silent, updates pending).
process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "";
process.env.ENCRYPTION_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret-0123456789";
delete process.env.DATABASE_URL;

import test from "node:test";
import assert from "node:assert/strict";

const handler = (await import("../pages/api/telegram.js")).default;
const { config } = await import("../pages/api/telegram.js");

function mockRes() {
  return {
    statusCode: null,
    payload: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; this.headersSent = true; return this; },
  };
}

test("bodyParser is disabled so the raw update reaches the handler", () => {
  assert.equal(config.api.bodyParser, false);
});

test("pre-parsed object body is not rejected as bad json", async () => {
  const req = {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "test-webhook-secret-0123456789" },
    body: { update_id: 424242, message: { text: "/start", chat: { id: 1 }, from: { id: 1 } } },
  };
  const res = mockRes();
  await handler(req, res);
  // BOT_TOKEN is empty in tests, so setup fails with 500 after parsing.
  // The regression was 400 "bad json" before parsing ever succeeded.
  assert.notEqual(res.statusCode, 400);
  assert.equal(res.statusCode, 500);
});
