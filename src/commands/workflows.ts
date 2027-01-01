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
import {
  escapeHtml,
  userFromCtx,
  formatError,
  parseArgs,
  askConfirmAction,
  registerConfirmAction,
  verifyAccountBinding,
  type AccountBinding,
} from "./shared.js";

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

type Accounts = Record<string, { accountId: string; label: string }>;

async function makeCtx(userId: number, args: string[], accounts?: Accounts): Promise<WorkflowCtx> {
  return {
    userId,
    args,
    accounts,
    conn: async (provider: string, accountId?: string) => {
      const c = await getConnection(userId, provider, accountId);
      return c
        ? {
            authType: c.authType as AuthType,
            token: c.token,
            identity: c.identity,
            accountId: c.accountId,
            label: c.label,
            teamId: c.teamId,
            teamSlug: c.teamSlug,
          }
        : null;
    },
    note: () => {},
    state: {},
    created: [],
  };
}

/** Active account per required provider, for prompts and re-checks. */
async function activeAccounts(userId: number, providers: string[]): Promise<Accounts> {
  const out: Accounts = {};
  for (const provider of providers) {
    const c = await getConnection(userId, provider);
    if (c) out[provider] = { accountId: c.accountId, label: c.label };
  }
  return out;
}

function accountLines(accounts: Accounts): string {
  const lines = Object.entries(accounts).map(
    ([provider, a]) => `Account: <b>${escapeHtml(a.label)}</b> (${escapeHtml(provider)})`
  );
  return lines.length ? `\n${lines.join("\n")}` : "";
}

async function runAndRender(ctx: Context, workflowId: string, args: string[], confirmed = false, accounts?: Accounts) {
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
    const wctx = await makeCtx(user.telegramUserId, args, accounts ?? (await activeAccounts(user.telegramUserId, wf.requires)));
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
    return `${heldBack.join(", ")} is switched off on this deployment (ENABLE_${heldBack[0].toUpperCase()}=true), so ${wf.id} cannot run yet`;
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
      else {
        const accounts = await activeAccounts(user.telegramUserId, w.requires);
        const labels = Object.entries(accounts)
          .map(([provider, a]) => `${provider}/${a.label}`)
          .join(", ");
        if (labels) suffix = ` <i>active accounts: ${escapeHtml(labels)}</i>`;
      }
    } else if (w.id === "site-launch") {
      suffix = ` ⏳ <i>needs Cloudflare enabled (ENABLE_CLOUDFLARE=true) and connected</i>`;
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
  // Bind the confirmation to the active account of every required
  // provider; execution re-checks all of them (see handler below).
  const accounts = await activeAccounts(user.telegramUserId, wf.requires);
  const first = wf.requires[0];
  await askConfirmAction(ctx, {
    kind: "workflow.run",
    args: { workflowId: wf.id, args: check.args, accounts },
    provider: first,
    accountId: first ? accounts[first]?.accountId : undefined,
    accountLabel: first ? accounts[first]?.label : undefined,
    question:
      `<b>${wf.icon} ${escapeHtml(wf.name)}</b> will:\n` +
      plan.map((line) => escapeHtml(line)).join("\n") +
      accountLines(accounts) +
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
  // Re-check every account this run was confirmed against. The
  // descriptor binding covered the first provider; the rest ride in
  // args.accounts and are verified here, before anything is created.
  const user = await userFromCtx(ctx);
  if (!user) return;
  const rawAccounts =
    args.accounts && typeof args.accounts === "object" ? (args.accounts as Record<string, unknown>) : {};
  const accounts: Accounts = {};
  for (const provider of wf.requires) {
    const entry = rawAccounts[provider] as { accountId?: unknown; label?: unknown } | undefined;
    if (!entry || typeof entry.accountId !== "string") continue; // legacy confirmation
    const binding: AccountBinding = {
      provider,
      accountId: entry.accountId,
      accountLabel: typeof entry.label === "string" ? entry.label : undefined,
    };
    const verdict = await verifyAccountBinding(user.telegramUserId, binding);
    if (!verdict.ok) {
      await ctx.reply(`${verdict.message}\nNothing was created.`, { parse_mode: "HTML" });
      return;
    }
    accounts[provider] = { accountId: entry.accountId, label: binding.accountLabel ?? entry.accountId };
  }
  await runAndRender(ctx, wf.id, check.args, true, accounts);
});

export function register(bot: Telegraf) {
  bot.command("workflows", (ctx) => cmdWorkflows(ctx));
  bot.command("run", (ctx) => cmdRun(ctx, argsOf(ctx)));
  bot.command("diagnose", (ctx) => cmdDiagnose(ctx));
}
