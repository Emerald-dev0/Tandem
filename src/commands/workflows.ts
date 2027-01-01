/**
 * Workflow commands (Phase 8) — /workflows, /run, /diagnose.
 *
 * Mutating workflows (ship-it, site-launch) go through a persisted
 * confirmation showing the full plan before step 1; args and provider
 * connections are validated before the confirmation is even offered.
 */

import { Telegraf, Context } from "telegraf";
import {
  WORKFLOWS,
  findWorkflow,
  runWorkflow,
  renderTask,
  validateWorkflowArgs,
  workflowPlan,
  type Workflow,
  type WorkflowCtx,
} from "../workflows.js";
import { getConnection, type AuthType, type Task } from "../store.js";
import { providerEnabled } from "../config.js";
import { escapeHtml, userFromCtx, formatError, parseArgs, askConfirmAction, registerConfirmAction } from "./shared.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

async function makeCtx(userId: number, args: string[]): Promise<WorkflowCtx> {
  return {
    userId,
    args,
    conn: async (provider: string) => {
      const c = await getConnection(userId, provider);
      return c ? { authType: c.authType as AuthType, token: c.token, identity: c.identity } : null;
    },
    note: () => {},
    state: {},
    created: [],
  };
}

async function runAndRender(ctx: Context, workflowId: string, args: string[], confirmed = false) {
  const user = await userFromCtx(ctx);
  if (!user) return;
  const wf = findWorkflow(workflowId);
  if (!wf) {
    return ctx.reply(`Unknown workflow "${escapeHtml(workflowId)}". See /workflows.`);
  }

  const status = await ctx.reply(`🔄 <b>${wf.icon} ${escapeHtml(wf.name)}</b> — starting…`, { parse_mode: "HTML" });

  const chatId = status.chat.id;
  const messageId = status.message_id;
  let lastText = "";

  const render = async (task: Task) => {
    const text = renderTask(task);
    if (text === lastText) return;
    lastText = text;
    await ctx.telegram
      .editMessageText(chatId, messageId, undefined, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } })
      .catch(() => {});
  };

  try {
    const wctx = await makeCtx(user.telegramUserId, args);
    // The persisted confirmation already consumed the destructive bucket.
    const task = await runWorkflow(wf, wctx, render, { skipRateLimit: confirmed && wf.mutating });
    await render(task);
  } catch (err) {
    await ctx.reply(formatError(err), { parse_mode: "HTML" });
  }
}

/** Why a workflow cannot run right now, or null when it can. */
async function unavailableReason(userId: number, wf: Workflow): Promise<string | null> {
  const heldBack = wf.requires.filter((p) => !providerEnabled(p));
  if (heldBack.length) {
    return `${heldBack.join(", ")} support is coming soon, so ${wf.id} cannot run yet`;
  }
  const missing: string[] = [];
  for (const provider of wf.requires) {
    if (!(await getConnection(userId, provider))) missing.push(provider);
  }
  if (missing.length) return `connect ${missing.join(" and ")} first (/connect ${missing[0]})`;
  return null;
}

export async function cmdWorkflows(ctx: Context) {
  const user = await userFromCtx(ctx);
  const lines: string[] = [];
  for (const w of WORKFLOWS) {
    let suffix = "";
    if (w.mutating && user) {
      const reason = await unavailableReason(user.telegramUserId, w);
      if (reason) suffix = ` ⏳ <i>unavailable: ${escapeHtml(reason)}</i>`;
    } else if (w.id === "site-launch") {
      suffix = ` ⏳ <i>needs Cloudflare enabled and connected</i>`;
    }
    lines.push(
      `${w.icon} <b>${escapeHtml(w.id)}</b>${w.argsHint ? ` ${escapeHtml(w.argsHint)}` : ""} — ${escapeHtml(w.description)}${suffix}`
    );
  }
  return ctx.reply(
    `🧩 <b>Workflows</b> — multi-step automations\n\n${lines.join("\n")}\n\n` +
      `/run <id> [args] to start one. ship-it and site-launch show the full plan and ask you to confirm before creating anything.`,
    { parse_mode: "HTML" }
  );
}

export async function cmdRun(ctx: Context, args: string[]) {
  const [id, ...rest] = args;
  if (!id) return ctx.reply("Usage: /run <workflow> [args…]\nSee /workflows.");
  // "run health check" / "run morning brief" arrive as two tokens.
  let wf = findWorkflow(id);
  let wfArgs = rest;
  if (rest.length && findWorkflow(`${id} ${rest[0]}`)) {
    wf = findWorkflow(`${id} ${rest[0]}`);
    wfArgs = rest.slice(1);
  }
  if (!wf) return ctx.reply(`Unknown workflow "${escapeHtml(id)}". See /workflows.`);

  const user = await userFromCtx(ctx);
  if (!user) return;

  // Validate args before confirmation or creation of anything.
  const check = validateWorkflowArgs(wf.id, wfArgs);
  if (!check.ok) {
    return ctx.reply(
      `⚠️ ${check.errors.map(escapeHtml).join("; ")}.\nUsage: <code>${escapeHtml(check.usage)}</code>\nNothing was created.`,
      { parse_mode: "HTML" }
    );
  }

  if (!wf.mutating) {
    await runAndRender(ctx, wf.id, check.args);
    return;
  }

  // Connection/enablement check before asking to confirm, so nobody
  // confirms a plan that cannot run.
  const reason = await unavailableReason(user.telegramUserId, wf);
  if (reason) {
    return ctx.reply(`⏳ <b>${escapeHtml(wf.id)}</b> can't run yet: ${escapeHtml(reason)}. Nothing was created.`, {
      parse_mode: "HTML",
    });
  }

  const plan = workflowPlan(wf.id, check.args);
  await askConfirmAction(ctx, {
    kind: "workflow.run",
    args: { workflowId: wf.id, args: check.args },
    question:
      `<b>${wf.icon} ${escapeHtml(wf.name)}</b> will:\n` +
      plan.map((line) => escapeHtml(line)).join("\n") +
      `\n\nRun it?`,
    yesLabel: `🚀 Yes, run ${wf.id}`,
  });
}

export async function cmdDiagnose(ctx: Context) {
  await runAndRender(ctx, "diagnose", []);
}

// Persisted-confirmation handler (serializable args only), registered
// at import so a Confirm tap works on any instance that loaded the bot.
registerConfirmAction("workflow.run", async (ctx, args) => {
  const workflowId = typeof args.workflowId === "string" ? args.workflowId : "";
  const wfArgs = Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === "string") : [];
  const wf = findWorkflow(workflowId);
  if (!wf || !wf.mutating) {
    await ctx.reply("That workflow confirmation is no longer valid. See /workflows.");
    return;
  }
  const check = validateWorkflowArgs(wf.id, wfArgs);
  if (!check.ok) {
    await ctx.reply(`⚠️ ${check.errors.map(escapeHtml).join("; ")}. Nothing was created.`, { parse_mode: "HTML" });
    return;
  }
  await runAndRender(ctx, wf.id, check.args, true);
});

export function register(bot: Telegraf) {
  bot.command("workflows", (ctx) => cmdWorkflows(ctx));
  bot.command("run", (ctx) => cmdRun(ctx, argsOf(ctx)));
  bot.command("diagnose", (ctx) => cmdDiagnose(ctx));
}
