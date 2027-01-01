import { createServer } from "node:http";
import { createBot, registerCommands } from "./bot.js";
import { config, requireBotToken, productionConfigProblems } from "./config.js";

requireBotToken();
const problems = productionConfigProblems();
if (problems.length) {
  console.error(`❌ Missing production config: ${problems.join(", ")}. See SETUP.md / .env.example.`);
  process.exit(1);
}

const bot = createBot();

async function main() {
  await registerCommands(bot);

  if (config.botMode === "webhook") {
    if (!config.webhookUrl) {
      console.error("❌ BOT_MODE=webhook but WEBHOOK_URL is not set. See SETUP.md.");
      process.exit(1);
    }
    if (!config.webhookSecret) {
      console.error("❌ BOT_MODE=webhook but TELEGRAM_WEBHOOK_SECRET is not set. Refusing to accept unverified updates.");
      process.exit(1);
    }
    const webhookPath = "/telegraf";
    // secret_token must go to createWebhook: Telegraf verifies the header
    // only for a secret passed here, and it registers the webhook itself.
    const webhookCallback = await bot.createWebhook({
      domain: config.webhookUrl,
      path: webhookPath,
      secret_token: config.webhookSecret,
    });
    const server = createServer((req, res) => {
      void webhookCallback(req, res);
    });
    server.listen(config.port, () => {
      console.log(`🤖 Tandem is live (webhook) on port ${config.port}`);
    });
  } else {
    await bot.telegram.deleteWebhook();
    bot.launch();
    console.log("🤖 Tandem is live (polling mode)");
    console.log("   Open Telegram and send /start to your bot.");
  }

  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start Tandem:", (err as Error)?.name ?? "error");
  process.exit(1);
});
