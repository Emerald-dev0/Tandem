/**
 * LLM command layer — plain words in, validated plan out.
 *
 * The model only ever proposes steps from the action registry
 * (src/actions.ts) restricted to what this user can actually run right
 * now (executor exists, provider enabled, account connected). Nothing
 * the model writes is executed directly: validatePlan checks the plan,
 * anything destructive or multi-step is shown to the user for a button
 * confirmation first, and execution goes through the existing command
 * handlers with their own confirmations intact (a nested confirmation
 * stops the plan — the user confirms that step, then re-asks for the
 * rest). Tool results are never sent back to the model; stored context
 * holds only the user's words and a one-line plan summary.
 *
 * When no provider is configured, the daily budget is spent, or every
 * provider is down, handleLlmMessage returns false and the caller
 * falls through to the deterministic NLP phrases, so the bot never
 * goes dumb because an LLM is unavailable.
 */

import { Telegraf, Context, Markup } from "telegraf";
import { ACTIONS, actionByName, type ActionDef } from "../actions.js";
import { providerEnabled } from "../config.js";
import {
  listConnections,
  getConnection,
  setActiveAccount,
  logActivity,
} from "../store.js";
import {
  escapeHtml,
  askConfirmAction,
  registerConfirmAction,
  userFromCtx,
  redactSecrets,
  parseArgs,
} from "./shared.js";
import {
  llmProviders,
  llmConfigured,
  validatePlan,
  chatPlan,
  systemPrompt,
  redactForLlm,
  checkLlmBudget,
  recordLlmUsage,
  getLlmUsage,
  llmBudget,
  getLlmContext,
  appendLlmContext,
  clearLlmContext,
  LlmUnavailable,
  type PlanStep,
} from "../llm.js";
import {
  cmdRepos,
  cmdRepo,
  cmdCreateRepo,
  cmdRepoDelete,
  cmdRepoEdit,
  cmdFile,
  cmdBranches,
  cmdBranch,
  cmdCommits,
  cmdCommitInfo,
  cmdPrs,
  cmdPr,
  cmdIssues,
  cmdIssue,
  cmdReleases,
  cmdRelease,
  cmdWorkflow,
  cmdRuns,
  cmdCollaborators,
  cmdSearch,
  cmdStar,
  cmdUnstar,
  cmdFork,
} from "./github.js";
import {
  cmdProjects,
  cmdProject,
  cmdCreateProject,
  cmdProjectDelete,
  cmdDeploy,
  cmdRedeploy,
  cmdDeployments,
  cmdDeployment,
  cmdDeploymentCancel,
  cmdPromote,
  cmdLogs,
  cmdEnv,
  cmdDomains,
  cmdDomainRemove,
  cmdVercelTeam,
} from "./vercel.js";
import {
  cmdZones,
  cmdZone,
  cmdDns,
  cmdDnsAdd,
  cmdDnsUpdate,
  cmdDnsDelete,
  cmdDnsCheck,
  cmdZoneSettings,
  cmdPurge,
  cmdWorkers,
  cmdPages,
  cmdR2,
  cmdKv,
  cmdD1,
  cmdSecurityLevel,
  cmdAnalytics,
} from "./cloudflare.js";
import {
  cmdServices,
  cmdService,
  cmdServiceStatus,
  cmdCreateService,
  cmdRestart,
  cmdScale,
  cmdSuspend,
  cmdResume,
  cmdServiceLogs,
  cmdServiceEnv,
} from "./render.js";
import {
  cmdActivity,
  cmdHistory,
  cmdTasks,
  cmdPermissions,
  cmdIntegration,
  cmdWatch,
  cmdUnwatch,
  cmdAlerts,
  cmdNotifications,
  cmdDigest,
} from "./monitoring.js";
import { cmdRun, cmdDiagnose } from "./workflows.js";

// ── Types ───────────────────────────────────────────────────────────

export type LlmAccounts = Record<string, { accountId: string; label: string }>;

type Executor = (ctx: Context, args: Record<string, unknown>) => Promise<unknown>;
type Cmd = (ctx: Context, args: string[]) => Promise<unknown>;

const PROVIDERS = ["github", "vercel", "cloudflare", "render"] as const;

// ── Arg conversion ──────────────────────────────────────────────────

const str = (args: Record<string, unknown>, key: string): string =>
  args[key] === undefined || args[key] === null ? "" : String(args[key]);

/** Drop empty tokens so optional args never shift positions wrongly. */
const argv = (...parts: (string | undefined)[]): string[] =>
  parts.filter((p): p is string => p !== undefined && p !== "");

/**
 * Generic positional conversion in registry arg order: undefined/null/
 * empty skipped, string[] spread, numbers stringified. Only used where
 * the handler's argv convention matches the registry order.
 */
function positional(actionName: string, args: Record<string, unknown>): string[] {
  const def = actionByName(actionName);
  if (!def) return [];
  const out: string[] = [];
  for (const arg of def.args) {
    const value = args[arg.name];
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) out.push(...value.map((v) => String(v)));
    else out.push(String(value));
  }
  return out;
}

const via =
  (actionName: string, cmd: Cmd): Executor =>
  (ctx, args) =>
    cmd(ctx, positional(actionName, args));

// ── Local tandem executors ──────────────────────────────────────────
// connections/accounts/account-use live in bot.ts, which imports this
// module — importing them back would be a cycle, so these are small
// local implementations over the same store calls. tandem.status is
// excluded for the same reason (its renderer lives in bot.ts).

async function renderAccounts(ctx: Context, onlyProvider?: string): Promise<void> {
  const user = await userFromCtx(ctx);
  if (!user) return void (await ctx.reply("❌ I couldn't identify your Telegram account."));
  const all = await listConnections(user.telegramUserId, onlyProvider);
  if (!all.length) {
    return void (await ctx.reply(
      onlyProvider
        ? `🔌 No ${escapeHtml(onlyProvider)} accounts connected. Use /connect ${escapeHtml(onlyProvider)}.`
        : "🔌 No accounts connected yet. Use /connect to link one.",
      { parse_mode: "HTML" }
    ));
  }
  const lines: string[] = ["🔌 <b>Connected accounts</b>"];
  for (const provider of PROVIDERS) {
    const accounts = all.filter((a) => a.provider === provider);
    if (!accounts.length) continue;
    lines.push(
      `\n<b>${escapeHtml(provider)}</b>${providerEnabled(provider) ? "" : " (switched off here)"}`,
      ...accounts.map(
        (a) => `${a.active ? "⭐" : "•"} ${escapeHtml(a.label)}${a.active ? " (active)" : ""}`
      )
    );
  }
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
}

async function execAccountUse(ctx: Context, args: Record<string, unknown>): Promise<void> {
  const provider = str(args, "provider");
  const wanted = str(args, "account");
  const user = await userFromCtx(ctx);
  if (!user) return void (await ctx.reply("❌ I couldn't identify your Telegram account."));
  const accounts = await listConnections(user.telegramUserId, provider);
  const norm = (v: string) => v.toLowerCase().replace(/^@/, "");
  const target = accounts.find(
    (a) =>
      a.accountId === wanted ||
      norm(a.label) === norm(wanted) ||
      norm(a.identity ?? "") === norm(wanted)
  );
  if (!target) {
    return void (await ctx.reply(
      accounts.length
        ? `❌ No ${escapeHtml(provider)} account matches <b>${escapeHtml(wanted)}</b>. Connected: ${accounts.map((a) => escapeHtml(a.label)).join(", ")}`
        : `❌ No ${escapeHtml(provider)} accounts connected. Use /connect.`,
      { parse_mode: "HTML" }
    ));
  }
  await setActiveAccount(user.telegramUserId, provider, target.accountId);
  await logActivity(
    user.telegramUserId,
    provider,
    "account.switch",
    `${provider}:${target.label}`
  ).catch(() => {});
  await ctx.reply(`✅ Active ${escapeHtml(provider)} account: <b>${escapeHtml(target.label)}</b>`, {
    parse_mode: "HTML",
  });
}

// ── Executor map ────────────────────────────────────────────────────
// Registry actions deliberately NOT mapped (never offered to the LLM):
//   tandem.connect / disconnect / reconnect — credential flows; the
//     user starts those themselves, never from a model plan.
//   tandem.status — renderer lives in bot.ts (import cycle).
//   github.commit_file — file content would come from the model.
//   vercel.env_set — the value must never come from the LLM (the
//     private intake flow owns it); env list/remove are fine.
//   cloudflare.dns_import — pasted record lines, not a plan step.

const EXECUTORS: Record<string, Executor> = {
  // Tandem itself
  "tandem.connections": (ctx) => renderAccounts(ctx),
  "tandem.accounts": (ctx, args) => renderAccounts(ctx, str(args, "provider") || undefined),
  "tandem.account_use": execAccountUse,
  "tandem.activity": via("tandem.activity", cmdActivity),
  "tandem.history": via("tandem.history", cmdHistory),
  "tandem.tasks": via("tandem.tasks", cmdTasks),
  "tandem.permissions": (ctx) => cmdPermissions(ctx),
  "tandem.integration": via("tandem.integration", cmdIntegration),
  "tandem.watch": via("tandem.watch", cmdWatch),
  "tandem.unwatch": via("tandem.unwatch", cmdUnwatch),
  "tandem.alerts": via("tandem.alerts", cmdAlerts),
  "tandem.alert_add": (ctx, args) => cmdAlerts(ctx, ["add", str(args, "event")]),
  "tandem.alert_remove": (ctx, args) => cmdAlerts(ctx, ["remove", str(args, "event")]),
  "tandem.notifications": via("tandem.notifications", cmdNotifications),
  "tandem.digest": via("tandem.digest", cmdDigest),

  // GitHub
  "github.repos": via("github.repos", cmdRepos),
  "github.repo": via("github.repo", cmdRepo),
  "github.create_repo": via("github.create_repo", cmdCreateRepo),
  "github.repo_delete": via("github.repo_delete", cmdRepoDelete),
  "github.repo_edit": (ctx, args) => {
    // Handler: [repo, "desc", ...text] or [repo, "public"|"private"].
    const field = str(args, "field").toLowerCase();
    if (field === "desc" || field === "description")
      return cmdRepoEdit(ctx, argv(str(args, "repo"), "desc", str(args, "value") || undefined));
    if (field === "public" || field === "private")
      return cmdRepoEdit(ctx, [str(args, "repo"), field]);
    return cmdRepoEdit(ctx, positional("github.repo_edit", args));
  },
  "github.file": via("github.file", cmdFile),
  "github.branches": via("github.branches", cmdBranches),
  // Registry calls this "branch details" but cmdBranch CREATES the
  // branch; EXTRA_CONFIRM below forces a plan confirmation for it.
  "github.branch": via("github.branch", cmdBranch),
  "github.commits": via("github.commits", cmdCommits),
  "github.commit_info": via("github.commit_info", cmdCommitInfo),
  "github.prs": via("github.prs", cmdPrs),
  "github.pr_view": (ctx, args) => cmdPr(ctx, ["view", str(args, "repo"), str(args, "number")]),
  "github.pr_comment": (ctx, args) =>
    cmdPr(ctx, ["comment", str(args, "repo"), str(args, "number"), str(args, "text")]),
  "github.pr_close": (ctx, args) =>
    cmdPr(ctx, [str(args, "state"), str(args, "repo"), str(args, "number")]),
  "github.pr_merge": (ctx, args) => cmdPr(ctx, ["merge", str(args, "repo"), str(args, "number")]),
  "github.issues": via("github.issues", cmdIssues),
  "github.issue_view": (ctx, args) =>
    cmdIssue(ctx, ["view", str(args, "repo"), str(args, "number")]),
  "github.issue_comment": (ctx, args) =>
    cmdIssue(ctx, ["comment", str(args, "repo"), str(args, "number"), str(args, "text")]),
  "github.issue_close": (ctx, args) =>
    cmdIssue(ctx, [str(args, "state"), str(args, "repo"), str(args, "number")]),
  "github.releases": via("github.releases", cmdReleases),
  "github.release_create": via("github.release_create", cmdRelease),
  "github.workflow_run": (ctx, args) =>
    cmdWorkflow(ctx, argv("run", str(args, "repo"), str(args, "workflow"), str(args, "ref") || undefined)),
  "github.runs": via("github.runs", cmdRuns),
  "github.run_cancel": (ctx, args) => cmdRuns(ctx, ["cancel", str(args, "repo"), str(args, "runId")]),
  "github.run_rerun": (ctx, args) => cmdRuns(ctx, ["rerun", str(args, "repo"), str(args, "runId")]),
  "github.collaborators": via("github.collaborators", cmdCollaborators),
  "github.search": via("github.search", cmdSearch),
  "github.star": via("github.star", cmdStar),
  "github.unstar": via("github.unstar", cmdUnstar),
  "github.fork": via("github.fork", cmdFork),

  // Vercel
  "vercel.projects": via("vercel.projects", cmdProjects),
  "vercel.project": via("vercel.project", cmdProject),
  "vercel.create_project": via("vercel.create_project", cmdCreateProject),
  "vercel.project_delete": via("vercel.project_delete", cmdProjectDelete),
  "vercel.deploy": via("vercel.deploy", cmdDeploy),
  "vercel.preview_deploy": (ctx, args) =>
    cmdDeploy(ctx, argv(str(args, "project"), "preview", str(args, "ref") || undefined)),
  "vercel.redeploy": via("vercel.redeploy", cmdRedeploy),
  "vercel.deployments": via("vercel.deployments", cmdDeployments),
  "vercel.deployment": via("vercel.deployment", cmdDeployment),
  "vercel.deployment_cancel": via("vercel.deployment_cancel", cmdDeploymentCancel),
  "vercel.promote": via("vercel.promote", cmdPromote),
  "vercel.logs": via("vercel.logs", cmdLogs),
  "vercel.env_list": via("vercel.env_list", cmdEnv),
  "vercel.env_remove": (ctx, args) => cmdEnv(ctx, ["rm", str(args, "project"), str(args, "key")]),
  "vercel.domains": via("vercel.domains", cmdDomains),
  "vercel.domain_add": (ctx, args) =>
    cmdDomains(ctx, ["add", str(args, "project"), str(args, "domain")]),
  "vercel.domain_remove": via("vercel.domain_remove", cmdDomainRemove),
  // Setting a team scope retargets later commands; EXTRA_CONFIRM
  // forces a plan confirmation when a team is actually being set.
  "vercel.team": via("vercel.team", cmdVercelTeam),

  // Cloudflare
  "cloudflare.zones": via("cloudflare.zones", cmdZones),
  "cloudflare.zone": via("cloudflare.zone", cmdZone),
  "cloudflare.dns_list": via("cloudflare.dns_list", cmdDns),
  "cloudflare.dns_add": via("cloudflare.dns_add", cmdDnsAdd),
  "cloudflare.dns_update": via("cloudflare.dns_update", cmdDnsUpdate),
  "cloudflare.dns_delete": via("cloudflare.dns_delete", cmdDnsDelete),
  "cloudflare.dns_check": via("cloudflare.dns_check", cmdDnsCheck),
  "cloudflare.zone_settings": via("cloudflare.zone_settings", cmdZoneSettings),
  "cloudflare.purge": via("cloudflare.purge", cmdPurge),
  "cloudflare.workers": via("cloudflare.workers", cmdWorkers),
  "cloudflare.pages": via("cloudflare.pages", cmdPages),
  "cloudflare.r2": via("cloudflare.r2", cmdR2),
  "cloudflare.kv": via("cloudflare.kv", cmdKv),
  "cloudflare.d1": via("cloudflare.d1", cmdD1),
  "cloudflare.security_level": via("cloudflare.security_level", cmdSecurityLevel),
  "cloudflare.analytics": via("cloudflare.analytics", cmdAnalytics),

  // Render
  "render.services": via("render.services", cmdServices),
  "render.service": via("render.service", cmdService),
  "render.service_status": via("render.service_status", cmdServiceStatus),
  "render.create_service": via("render.create_service", cmdCreateService),
  "render.restart": via("render.restart", cmdRestart),
  "render.service_scale": via("render.service_scale", cmdScale),
  "render.service_suspend": via("render.service_suspend", cmdSuspend),
  "render.service_resume": via("render.service_resume", cmdResume),
  "render.service_logs": via("render.service_logs", cmdServiceLogs),
  // No dedicated deploys handler; cmdDeployments takes ["render", svc].
  "render.service_deploys": (ctx, args) => cmdDeployments(ctx, ["render", str(args, "service")]),
  "render.service_env": via("render.service_env", cmdServiceEnv),

  // Workflows (cmdRun asks its own confirmation for mutating ones;
  // executePlanSteps stops there and the user confirms that step).
  "workflow.diagnose": (ctx) => cmdDiagnose(ctx),
  "workflow.morning": (ctx) => cmdRun(ctx, ["morning"]),
  "workflow.ship_it": (ctx, args) =>
    cmdRun(ctx, argv("ship-it", str(args, "name"), str(args, "visibility") || undefined)),
  "workflow.site_launch": (ctx, args) =>
    cmdRun(ctx, ["site-launch", str(args, "name"), str(args, "domain")]),
};

/**
 * Steps that must confirm even though the registry marks them
 * non-destructive: github.branch actually creates a branch, and
 * vercel.team with a team argument retargets the account's scope.
 */
function needsExtraConfirm(step: PlanStep): boolean {
  if (step.action === "github.branch") return true;
  if (step.action === "vercel.team") {
    const team = str(step.args ?? {}, "team");
    return team !== "" && team !== "list";
  }
  return false;
}

/** Providers whose active account a step will run against. */
function stepProviders(step: PlanStep): string[] {
  const def = actionByName(step.action);
  if (!def) return [];
  if (def.provider === "workflow") {
    if (step.action === "workflow.ship_it") return ["github", "vercel"];
    if (step.action === "workflow.site_launch") return ["github", "vercel", "cloudflare"];
    return [];
  }
  if (def.provider === "tandem") {
    if (step.action === "tandem.watch" || step.action === "tandem.unwatch") return ["github"];
    if (step.action === "tandem.account_use") {
      const provider = str(step.args ?? {}, "provider");
      return (PROVIDERS as readonly string[]).includes(provider) ? [provider] : [];
    }
    return [];
  }
  return [def.provider];
}

// ── Availability ────────────────────────────────────────────────────

export async function availableActionsForUser(
  userId: number
): Promise<{ actions: ActionDef[]; accounts: LlmAccounts }> {
  const accounts: LlmAccounts = {};
  for (const provider of PROVIDERS) {
    const all = await listConnections(userId, provider).catch(() => []);
    const active = all.find((a) => a.active) ?? all[0];
    if (active) accounts[provider] = { accountId: active.accountId, label: active.label };
  }
  const has = (provider: string) => Boolean(accounts[provider]);
  const usable = (provider: string) => has(provider) && providerEnabled(provider);

  const actions = ACTIONS.filter((action) => {
    if (!EXECUTORS[action.name]) return false;
    switch (action.provider) {
      case "github":
      case "vercel":
      case "cloudflare":
      case "render":
        return usable(action.provider);
      case "workflow":
        if (action.name === "workflow.ship_it") return usable("github") && usable("vercel");
        if (action.name === "workflow.site_launch")
          return usable("github") && usable("vercel") && usable("cloudflare");
        return true; // diagnose, morning
      case "tandem":
        // Watching installs a GitHub webhook; switching needs at
        // least one connected provider to switch between.
        if (action.name === "tandem.watch" || action.name === "tandem.unwatch")
          return usable("github");
        if (action.name === "tandem.account_use")
          return PROVIDERS.some((p) => usable(p));
        return true;
    }
  });
  return { actions, accounts };
}

// ── Plan display ────────────────────────────────────────────────────

function displayDescription(step: PlanStep): string {
  // Registry text is wrong for this one; the user confirming the plan
  // must see what will actually happen.
  if (step.action === "github.branch") return "Create a branch";
  return actionByName(step.action)?.description ?? step.action;
}

function displayArgs(step: PlanStep): string {
  const def = actionByName(step.action);
  const args = step.args ?? {};
  const keys = def ? def.args.map((a) => a.name) : Object.keys(args);
  const parts: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null || value === "") continue;
    const raw = Array.isArray(value) ? value.map(String).join(", ") : String(value);
    const clean = redactSecrets(redactForLlm(raw)).slice(0, 80);
    parts.push(`${key}=${clean}`);
  }
  return parts.join(", ");
}

export function planDisplay(steps: PlanStep[], accounts: LlmAccounts): string {
  // Track account switches inside the plan so later steps show the
  // account they will really run against, not the pre-plan one.
  const labels: Record<string, string> = {};
  for (const [provider, account] of Object.entries(accounts)) labels[provider] = account.label;

  const lines = steps.map((step, i) => {
    const def = actionByName(step.action);
    const destructive = (def?.destructive ?? true) || needsExtraConfirm(step);
    const args = displayArgs(step);
    const accountPart = stepProviders(step)
      .filter((p) => labels[p])
      .map((p) => `${escapeHtml(p)}: <b>${escapeHtml(labels[p])}</b>`)
      .join(", ");
    const line =
      `${i + 1}. ${destructive ? "⚠️ " : ""}${escapeHtml(displayDescription(step))}` +
      (args ? ` <code>${escapeHtml(args)}</code>` : "") +
      (accountPart ? ` (${accountPart})` : "");
    if (step.action === "tandem.account_use") {
      const provider = str(step.args ?? {}, "provider");
      const account = str(step.args ?? {}, "account");
      if (provider && account) labels[provider] = account;
    }
    return line;
  });
  return `<b>Plan:</b>\n${lines.join("\n")}`;
}

/** Only the accounts the plan actually touches ride in the descriptor. */
function accountsForSteps(steps: PlanStep[], accounts: LlmAccounts): LlmAccounts {
  const out: LlmAccounts = {};
  for (const step of steps) {
    for (const provider of stepProviders(step)) {
      if (accounts[provider]) out[provider] = accounts[provider];
    }
  }
  return out;
}

// ── Plan execution ──────────────────────────────────────────────────

/**
 * Wrap ctx so every reply text is captured (keyboards and everything
 * else forwarded untouched). Workflow renders edit a status message
 * instead of replying, so editMessageText is captured too.
 */
function capturingCtx(ctx: Context, captured: string[]): Context {
  return new Proxy(ctx, {
    get(target, prop, receiver) {
      if (prop === "reply" || prop === "replyWithHTML") {
        const original = Reflect.get(target, prop, target) as (
          ...a: unknown[]
        ) => Promise<unknown>;
        return (...a: unknown[]) => {
          if (typeof a[0] === "string") captured.push(a[0]);
          return original.apply(target, a);
        };
      }
      if (prop === "telegram") {
        const telegram = Reflect.get(target, prop, target) as unknown as Record<string, unknown>;
        return new Proxy(telegram, {
          get(tTarget, tProp, tReceiver) {
            const value = Reflect.get(tTarget, tProp, tTarget);
            if (tProp === "editMessageText" && typeof value === "function") {
              return (...a: unknown[]) => {
                // (chatId, messageId, inlineMessageId, text, extra)
                if (typeof a[3] === "string") captured.push(a[3]);
                return (value as (...x: unknown[]) => unknown).apply(tTarget, a);
              };
            }
            return typeof value === "function"
              ? (value as (...x: unknown[]) => unknown).bind(tTarget)
              : value;
          },
        });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...x: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

const isNestedConfirm = (text: string): boolean =>
  (text.includes("⚠️") && text.includes("expires in 10 minutes")) ||
  text.includes("exactly to confirm");

const isFailure = (text: string): boolean =>
  text.includes("❌") ||
  text.includes("🚫") ||
  /^Usage:/m.test(text) ||
  text.includes("isn't connected yet") ||
  text.includes("switched off on this deployment");

export async function executePlanSteps(
  ctx: Context,
  steps: PlanStep[],
  accounts: LlmAccounts
): Promise<{ done: number; stopped?: string }> {
  const user = await userFromCtx(ctx);
  if (!user) {
    await ctx.reply("❌ I couldn't identify your Telegram account.").catch(() => {});
    return { done: 0, stopped: "unknown user" };
  }

  const logPlan = () =>
    logActivity(
      user.telegramUserId,
      null,
      "llm.plan",
      redactSecrets(
        `${steps.map((s) => s.action).join(", ")}` +
          (Object.keys(accounts).length
            ? ` [${Object.entries(accounts)
                .map(([p, a]) => `${p}/${a.label}`)
                .join(", ")}]`
            : "")
      ).slice(0, 400)
    ).catch(() => {});

  // The plan was confirmed against these accounts; if any of them is
  // no longer the active one, run nothing rather than retargeting.
  for (const [provider, account] of Object.entries(accounts)) {
    const active = await getConnection(user.telegramUserId, provider).catch(() => undefined);
    if (!active || active.accountId !== account.accountId) {
      await logPlan();
      const stopped = `${provider} account ${account.label} is no longer active`;
      await ctx
        .reply(
          `🚫 Not run: this plan was for ${escapeHtml(provider)} account <b>${escapeHtml(account.label)}</b>, ` +
            `but ${active ? `the active account is now <b>${escapeHtml(active.label)}</b>` : `no ${escapeHtml(provider)} account is connected`}. ` +
            `Ask again and I'll plan against the current account.`,
          { parse_mode: "HTML" }
        )
        .catch(() => {});
      return { done: 0, stopped };
    }
  }

  let done = 0;
  let stopped: string | undefined;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const executor = EXECUTORS[step.action];
    if (!executor) {
      stopped = `step ${i + 1} (${step.action}) is not available to run`;
      break;
    }
    const captured: string[] = [];
    try {
      await executor(capturingCtx(ctx, captured), step.args ?? {});
    } catch (err) {
      console.error("Tandem LLM plan step error:", (err as Error)?.name ?? "error");
      stopped = `step ${i + 1} (${step.action}) failed`;
      break;
    }
    if (captured.some(isNestedConfirm)) {
      stopped =
        `step ${i + 1} (${step.action}) needs your confirmation above — ` +
        `confirm it, then ask me again for the remaining steps`;
      break;
    }
    if (captured.some(isFailure)) {
      stopped = `step ${i + 1} (${step.action}) did not succeed`;
      break;
    }
    done++;
  }

  await logPlan();
  const summary = stopped
    ? `⏸ Plan stopped: ${done}/${steps.length} step(s) done. ${stopped}.`
    : `✅ Plan done: ${done}/${steps.length} step(s).`;
  await ctx.reply(escapeHtml(summary), { parse_mode: "HTML" }).catch(() => {});
  return stopped ? { done, stopped } : { done };
}

// ── Message handling ────────────────────────────────────────────────

const SETUP_HINT =
  "Set one of GEMINI_API_KEY, GROQ_API_KEY or OPENROUTER_API_KEY " +
  "(or LLM_BASE_URL for an OpenAI-compatible endpoint) in the deployment env, then redeploy.";

/** "3/100 requests, 12,345/200,000 tokens" from llm.ts usage shapes. */
function fmtUsageBudget(usage: unknown, budget: unknown): string {
  const u = (usage ?? {}) as Record<string, unknown>;
  const b = (budget ?? {}) as Record<string, unknown>;
  const pair = (key: string) =>
    typeof u[key] === "number" && typeof b[key] === "number"
      ? `${(u[key] as number).toLocaleString("en-US")}/${(b[key] as number).toLocaleString("en-US")} ${key}`
      : null;
  return [pair("requests"), pair("tokens")].filter(Boolean).join(", ") || "usage unknown";
}

async function appendContext(
  userId: number,
  userText: string,
  assistantSummary: string
): Promise<void> {
  await appendLlmContext(userId, "user", redactForLlm(userText).slice(0, 1000)).catch(() => {});
  await appendLlmContext(userId, "assistant", assistantSummary.slice(0, 1000)).catch(() => {});
}

export async function handleLlmMessage(ctx: Context, text: string): Promise<boolean> {
  if (!llmConfigured()) return false;
  const user = await userFromCtx(ctx).catch(() => null);
  if (!user) return false;
  const userId = user.telegramUserId;

  const budget = await checkLlmBudget(userId).catch(() => null);
  if (!budget?.ok) return false; // silent: regex fallback runs
  const providers = llmProviders();
  if (!providers.length) return false;

  const { actions, accounts } = await availableActionsForUser(userId);

  const progress = await ctx
    .reply("🧠 Thinking…", {
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback("🚫 Cancel", "flow:cancel")],
      ]).reply_markup,
    })
    .catch(() => null);
  const chatId = progress?.chat.id ?? ctx.chat?.id;
  const progressId = progress?.message_id;

  /** Replace the progress message with the result, or reply fresh. */
  const finish = async (html: string): Promise<void> => {
    if (chatId !== undefined && progressId !== undefined) {
      const edited = await ctx.telegram
        .editMessageText(chatId, progressId, undefined, html, {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        })
        .then(() => true)
        .catch(() => false);
      if (edited) return;
    }
    await ctx.reply(html, { parse_mode: "HTML" }).catch(() => {});
  };
  /** Remove the progress message so the fallback reply stands alone. */
  const abandon = async (): Promise<void> => {
    if (chatId !== undefined && progressId !== undefined) {
      await ctx.telegram.deleteMessage(chatId, progressId).catch(() => {});
    }
  };

  const accountContext =
    Object.entries(accounts)
      .map(([provider, a]) => `${provider}: ${a.label}`)
      .join("; ") || "no provider accounts connected";
  const stored = await getLlmContext(userId).catch(() => []);
  const messages = [
    { role: "system", content: systemPrompt(`Active accounts — ${accountContext}`) },
    ...stored.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: redactForLlm(text) },
  ];

  let result;
  try {
    result = await chatPlan(providers, messages, actions);
  } catch (err) {
    if (!(err instanceof LlmUnavailable)) {
      console.error("Tandem LLM error:", (err as Error)?.name ?? "error");
    }
    await abandon();
    return false;
  }
  if (result.usage !== undefined && result.usage !== null) {
    await recordLlmUsage(userId, result.usage).catch(() => {});
  }

  const steps = result.steps ?? [];

  // No steps: a clarification question or a plain answer.
  if (!steps.length) {
    const answer =
      redactSecrets(redactForLlm(result.text ?? "")).trim().slice(0, 3500) ||
      "🤔 I need a bit more detail — what exactly should I do, and on which repo/project?";
    await finish(escapeHtml(answer));
    await appendContext(userId, text, answer);
    return true;
  }

  const verdict = validatePlan(steps, new Set(actions.map((a) => a.name)));
  if (!verdict.ok) {
    const problems = (verdict.errors ?? []).slice(0, 5);
    await finish(
      "🤔 I couldn't turn that into a safe plan" +
        (problems.length
          ? `:\n${problems.map((p) => `• ${escapeHtml(redactSecrets(String(p)).slice(0, 200))}`).join("\n")}`
          : ".") +
        "\n\nTry rephrasing, or /help for the direct commands. Nothing was run."
    );
    await appendContext(userId, text, `Invalid plan rejected: ${problems.join("; ")}`);
    return true;
  }

  const plan = verdict.steps?.length ? verdict.steps : steps;
  const summary = `Plan: ${plan.map((s) => s.action).join(", ")}`;
  const mustConfirm =
    verdict.needsConfirm || plan.length > 1 || plan.some(needsExtraConfirm);

  if (mustConfirm) {
    await finish("🧠 Here's my plan — check it below 👇");
    await askConfirmAction(ctx, {
      kind: "llm.plan",
      args: { steps: plan, accounts: accountsForSteps(plan, accounts) },
      question: planDisplay(plan, accounts),
      yesLabel: "✅ Run this plan",
    });
    await appendContext(userId, text, summary);
    return true;
  }

  // Single read-only step: run it straight away.
  await finish(`🧠 ${planDisplay(plan, accounts)}`);
  await executePlanSteps(ctx, plan, accountsForSteps(plan, accounts));
  await appendContext(userId, text, summary);
  return true;
}

// ── Commands ────────────────────────────────────────────────────────

export async function cmdAsk(ctx: Context, args: string[]): Promise<void> {
  const question = args.join(" ").trim();
  if (!question) {
    return void (await ctx.reply(
      "Usage: /ask <anything>\nExample: /ask deploy my-app to vercel and show the latest deployments\n" +
        "Anything that changes things is shown as a plan for you to confirm first."
    ));
  }
  if (!llmConfigured()) {
    return void (await ctx.reply(
      `🧠 <b>No LLM provider is configured on this deployment.</b>\n\n${SETUP_HINT}\n\n` +
        "Meanwhile the direct commands and plain phrases (\"list my repos\", \"deploy my-app\") still work — /help lists them.",
      { parse_mode: "HTML" }
    ));
  }
  const user = await userFromCtx(ctx);
  if (user) {
    const budget = await checkLlmBudget(user.telegramUserId).catch(() => null);
    if (budget && !budget.ok) {
      return void (await ctx.reply(
        `🧠 <b>Today's LLM budget is used up</b> (${escapeHtml(fmtUsageBudget(budget.usage, budget.budget))}` +
          `${budget.reason ? ` — ${escapeHtml(String(budget.reason))}` : ""}).\n\n` +
          "It resets tomorrow. Direct commands and plain phrases still work — /help lists them.",
        { parse_mode: "HTML" }
      ));
    }
  }
  const handled = await handleLlmMessage(ctx, question).catch(() => false);
  if (!handled) {
    await ctx.reply(
      "🧠 The LLM providers are unavailable right now, so I couldn't plan that. " +
        "Direct commands and plain phrases still work — /help lists them."
    );
  }
}

export async function cmdLlm(ctx: Context): Promise<void> {
  const providers = llmProviders();
  if (!providers.length) {
    return void (await ctx.reply(
      `🧠 <b>LLM layer: not configured.</b>\n\n${SETUP_HINT}\n\n` +
        "Once set, /ask <anything> plans in plain words and asks you to confirm anything that changes things.",
      { parse_mode: "HTML" }
    ));
  }
  const user = await userFromCtx(ctx);
  const [usage, budget, context] = user
    ? await Promise.all([
        getLlmUsage(user.telegramUserId).catch(() => undefined),
        Promise.resolve(llmBudget()).catch(() => undefined),
        getLlmContext(user.telegramUserId).catch(() => []),
      ])
    : [undefined, undefined, []];
  const lines = [
    "🧠 <b>LLM layer</b>",
    "",
    "<b>Providers</b> (tried in this order):",
    ...providers.map(
      (p, i) => `${i + 1}. ${escapeHtml(p.id)} — <code>${escapeHtml(p.model)}</code>`
    ),
    "",
    `Today's usage: <b>${escapeHtml(fmtUsageBudget(usage, budget))}</b>`,
    `Conversation context: ${context.length} message(s) stored — /forget clears it.`,
    "",
    "<i>Privacy: your message (secrets redacted) and the list of actions you can run go to the provider; " +
      "command results and credentials never do. Anything that changes things needs your confirmation first.</i>",
  ];
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
}

export async function cmdForget(ctx: Context): Promise<void> {
  const user = await userFromCtx(ctx);
  if (user) await clearLlmContext(user.telegramUserId).catch(() => {});
  await ctx.reply("🧠 Forgotten — conversation context cleared. /ask starts fresh.");
}

// ── Registration ────────────────────────────────────────────────────

function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

/** Shape-check a persisted plan descriptor before trusting it. */
function sanitizeSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: PlanStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { action, args } = entry as Record<string, unknown>;
    if (typeof action !== "string" || !EXECUTORS[action]) continue;
    steps.push({
      action,
      args:
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {},
    });
  }
  return steps;
}

function sanitizeAccounts(raw: unknown): LlmAccounts {
  const out: LlmAccounts = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [provider, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(PROVIDERS as readonly string[]).includes(provider)) continue;
    if (!value || typeof value !== "object") continue;
    const { accountId, label } = value as Record<string, unknown>;
    if (typeof accountId === "string" && typeof label === "string") {
      out[provider] = { accountId, label };
    }
  }
  return out;
}

export function registerLlm(bot: Telegraf): void {
  bot.command("ask", (ctx) => cmdAsk(ctx, argsOf(ctx)));
  bot.command("llm", (ctx) => cmdLlm(ctx));
  bot.command("forget", (ctx) => cmdForget(ctx));
  registerConfirmAction("llm.plan", async (ctx, args) => {
    const steps = sanitizeSteps(args.steps);
    if (!steps.length) {
      await ctx.reply("🚫 That plan is no longer valid. Ask me again and I'll re-plan it.");
      return;
    }
    await executePlanSteps(ctx, steps, sanitizeAccounts(args.accounts));
  });
}
