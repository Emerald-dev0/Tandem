/**
 * Phase 8 — deterministic workflow orchestration.
 *
 * A workflow is an ordered list of steps. Every step is one provider API
 * call (serverless-safe), reports progress, and fails loudly with the
 * step that broke. Runs are recorded as tasks for /tasks and /history.
 *
 * Mutating workflows (ship-it, site-launch) must be confirmed by the
 * caller with the full plan (see workflowPlan) before runWorkflow is
 * invoked; arg validation and provider preflight run before anything
 * is created, and a partial failure lists what was created and left
 * behind (there is no rollback).
 */

import {
  saveTask,
  type Task,
  type TaskStep,
} from "./store.js";
import { checkLimit, checkDestructiveLimit } from "./ratelimit.js";
import { providerEnabled } from "./config.js";
import { randomHex } from "./vault.js";
import { escapeHtml, redactSecrets, logAccountActivity } from "./commands/shared.js";
import * as gh from "./providers/github.js";
import * as vc from "./providers/vercel.js";
import * as cf from "./providers/cloudflare.js";
import type { AuthType } from "./store.js";

export interface WorkflowConnection {
  authType: AuthType;
  token: string;
  identity?: string;
  accountId?: string;
  label?: string;
  teamId?: string;
  teamSlug?: string;
}

export interface WorkflowCtx {
  userId: number;
  args: string[];
  /**
   * Connection (authType + decrypted secret) or null when not connected.
   * No accountId = the active account; an accountId targets that account.
   */
  conn(provider: string, accountId?: string): Promise<WorkflowConnection | null>;
  /** Accounts this run was confirmed against, by provider. */
  accounts?: Record<string, { accountId: string; label: string }>;
  /** Free-form progress line for the live status message. */
  note(line: string): void;
  /**
   * Per-run scratch state (e.g. the repo created in step 1). Owned by
   * this run only — concurrent runs never share it. runWorkflow
   * initialises it when the caller did not.
   */
  state?: Record<string, string>;
  /** Resources this run created, for the partial-failure orphan list. */
  created?: string[];
}

export interface WorkflowStep {
  label: string;
  /** Providers this step needs — missing ones skip the step with a hint. */
  needs?: string[];
  run: (ctx: WorkflowCtx) => Promise<string>;
}

export interface Workflow {
  id: string;
  name: string;
  icon: string;
  description: string;
  argsHint: string;
  /** True when the workflow creates/changes real resources. */
  mutating: boolean;
  /** Providers that must be enabled AND connected before step 1. */
  requires: string[];
  steps: WorkflowStep[];
}

async function requireConn(ctx: WorkflowCtx, provider: string) {
  const c = await ctx.conn(provider);
  if (!c) throw new Error(`${provider} is not connected — run /connect ${provider} first`);
  return c;
}

function state(ctx: WorkflowCtx): Record<string, string> {
  ctx.state ??= {};
  return ctx.state;
}

function created(ctx: WorkflowCtx, resource: string): void {
  ctx.created ??= [];
  ctx.created.push(resource);
}

// ── Arg validation (pure, runs in preflight before anything is created) ──

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isValidWorkflowName(name: string): boolean {
  return NAME_RE.test(name) && !name.endsWith(".git") && !name.includes("..");
}

export function isValidDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!d || d.length > 253 || d.includes("://") || /[\s/:@?#[\]]/.test(d)) return false;
  const labels = d.split(".");
  if (labels.length < 2) return false;
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1])) return false;
  return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

export interface WorkflowArgsResult {
  ok: boolean;
  errors: string[];
  /** Normalised args (defaults filled, domain lowercased). */
  args: string[];
  usage: string;
}

/**
 * Validate workflow args without touching any provider. Callers show
 * `errors` + `usage` and create nothing when ok is false.
 */
export function validateWorkflowArgs(workflowId: string, rawArgs: string[]): WorkflowArgsResult {
  const wf = findWorkflow(workflowId);
  const usage = wf ? `/run ${wf.id}${wf.argsHint ? ` ${wf.argsHint}` : ""}` : "/run <workflow> [args…]";
  const errors: string[] = [];
  const args = rawArgs.map((a) => a.trim()).filter(Boolean);
  if (!wf) return { ok: false, errors: [`unknown workflow "${workflowId}"`], args, usage };

  if (wf.id === "ship-it") {
    const [name, visibility, ...extra] = args;
    if (!name) errors.push("a name is required");
    else if (!isValidWorkflowName(name))
      errors.push(`"${name}" is not a valid repo/project name (letters, digits, . _ -, starting alphanumeric)`);
    if (visibility !== undefined && visibility !== "private" && visibility !== "public")
      errors.push(`visibility must be "private" or "public", not "${visibility}"`);
    if (extra.length) errors.push(`unexpected extra argument(s): ${extra.join(" ")}`);
    return { ok: errors.length === 0, errors, args: name ? [name, visibility ?? "private"] : args, usage };
  }

  if (wf.id === "site-launch") {
    const [name, domain, ...extra] = args;
    if (!name) errors.push("a name is required");
    else if (!isValidWorkflowName(name))
      errors.push(`"${name}" is not a valid repo/project name (letters, digits, . _ -, starting alphanumeric)`);
    if (!domain) errors.push("a domain is required (nothing is created without one)");
    else if (!isValidDomain(domain))
      errors.push(`"${domain}" is not a valid domain (expected e.g. example.com or www.example.com, no scheme/path)`);
    if (extra.length) errors.push(`unexpected extra argument(s): ${extra.join(" ")}`);
    return {
      ok: errors.length === 0,
      errors,
      args: name && domain ? [name, domain.toLowerCase().replace(/\.$/, "")] : args,
      usage,
    };
  }

  // Read-only workflows take no args; reject stray ones instead of
  // silently ignoring a mistyped workflow id or target.
  if (args.length) errors.push(`${wf.id} takes no arguments (got: ${args.join(" ")})`);
  return { ok: errors.length === 0, errors, args: [], usage };
}

/** Human-readable full plan shown in the confirmation gate. Pure. */
export function workflowPlan(workflowId: string, rawArgs: string[]): string[] {
  const { args } = validateWorkflowArgs(workflowId, rawArgs);
  if (workflowId === "ship-it") {
    const [name, visibility] = args;
    return [
      `1. Create GitHub repo "${name}" (${visibility ?? "private"}, auto-initialised)`,
      `2. Create Vercel project "${name}" linked to that repo`,
      `3. Deploy to Vercel production from main`,
      `No rollback: if a later step fails, what was already created stays and is listed for you.`,
    ];
  }
  if (workflowId === "site-launch") {
    const [name, domain] = args;
    const apex = (domain ?? "").split(".").length === 2;
    return [
      `1. Create private GitHub repo "${name}" (auto-initialised)`,
      `2. Create Vercel project "${name}", attach domain ${domain}, deploy to production from main`,
      apex
        ? `3. Add Cloudflare DNS A record ${domain} → 76.76.21.21 (Vercel apex, DNS-only)`
        : `3. Add Cloudflare DNS CNAME record ${domain} → cname.vercel-dns.com (DNS-only)`,
      `4. Check public DNS resolution (propagation can take a few minutes)`,
      `No rollback: if a later step fails, what was already created stays and is listed for you.`,
    ];
  }
  const wf = findWorkflow(workflowId);
  return wf ? wf.steps.map((s, i) => `${i + 1}. ${s.label}`) : [];
}

// ── Stuck tasks ─────────────────────────────────────────────────────

/** A task still "running" this long after its last update is stuck. */
export const STUCK_AFTER_MS = 15 * 60 * 1000;

export function isTaskStuck(task: Task, now: number = Date.now()): boolean {
  if (task.status !== "running") return false;
  const updated = new Date(task.updatedAt).getTime();
  return Number.isFinite(updated) && now - updated > STUCK_AFTER_MS;
}

/** Pure: copy of the task marked failed because it got stuck. */
export function markStuckTask(task: Task, now: number = Date.now()): Task {
  if (!isTaskStuck(task, now)) return task;
  return {
    ...task,
    status: "failed",
    updatedAt: new Date(now).toISOString(),
    steps: task.steps.map((s) =>
      s.status === "running"
        ? { ...s, status: "failed" as const, detail: "stuck — no progress for over 15 minutes, marked failed" }
        : s.status === "pending"
          ? { ...s, status: "skipped" as const, detail: "never ran (task got stuck)" }
          : s
    ),
  };
}

/**
 * Reaper for list/read paths: persist stuck tasks as failed so /tasks
 * and /history stop showing them as in-progress forever.
 */
export async function reapStuckTasks(userId: number, tasks: Task[], now: number = Date.now()): Promise<Task[]> {
  const out: Task[] = [];
  for (const task of tasks) {
    const marked = markStuckTask(task, now);
    if (marked !== task) await saveTask(userId, marked).catch(() => {});
    out.push(marked);
  }
  return out;
}

// ── Workflow definitions ────────────────────────────────────────────

export const WORKFLOWS: Workflow[] = [
  {
    id: "diagnose",
    name: "Health check",
    icon: "🩺",
    description: "Check storage, vault, and every provider connection.",
    argsHint: "",
    mutating: false,
    requires: [],
    steps: [
      {
        label: "Storage",
        run: async () => {
          const { storageMode } = await import("./storage.js");
          return `storage mode: ${storageMode()}`;
        },
      },
      {
        label: "Vault",
        run: async () => {
          const { vaultReady } = await import("./vault.js");
          return vaultReady() ? "encryption key present" : "no ENCRYPTION_KEY — /connect will offer to generate one";
        },
      },
      {
        label: "Connections",
        run: async (ctx) => {
          const { listConnections } = await import("./store.js");
          const { validateToken } = await import("./providers/index.js");
          const conns = await listConnections(ctx.userId);
          if (!conns.length) return "no providers connected yet";
          const results: string[] = [];
          // Every account is checked with its OWN token, labelled, with
          // the active one marked — never the active token repeatedly.
          for (const c of conns) {
            const full = await ctx.conn(c.provider, c.accountId);
            const name = `${c.provider}/${c.label}${c.active ? " (active)" : ""}`;
            if (!full) {
              results.push(`${name}: ?`);
              continue;
            }
            const check: import("./providers/index.js").ValidationResult = await validateToken(c.provider, full.token, {
              allowAppInstall: full.authType === "app_install",
            }).catch(
              (e: Error) => ({ ok: false, error: redactSecrets(e.message) })
            );
            results.push(
              `${name}: ${check.ok ? `ok (${check.identity ?? "verified"})${check.warning ? ` — warning: ${redactSecrets(check.warning)}` : ""}` : `FAILED — ${redactSecrets(check.error ?? "unknown")}`}`
            );
          }
          return results.join("; ");
        },
      },
    ],
  },
  {
    id: "ship-it",
    name: "Ship it",
    icon: "🚀",
    description: "Create a repo, connect it to Vercel, and deploy it.",
    argsHint: "<name> [private|public]",
    mutating: true,
    requires: ["github", "vercel"],
    steps: [
      {
        label: "Create GitHub repo",
        needs: ["github"],
        run: async (ctx) => {
          const [name, visibility] = ctx.args;
          const c = await requireConn(ctx, "github");
          const repo = await gh.createRepo(c as gh.GithubConn, name, {
            isPrivate: (visibility ?? "private") !== "public",
            autoInit: true,
            description: "Created by Tandem 🤖",
          });
          state(ctx).repoFullName = repo.fullName;
          created(ctx, `GitHub repo ${repo.fullName} (account ${c.label ?? "active"})`);
          return `repo ${repo.fullName} (${repo.private ? "private" : "public"}, account ${c.label ?? "active"})`;
        },
      },
      {
        label: "Create Vercel project",
        needs: ["vercel"],
        run: async (ctx) => {
          const [name] = ctx.args;
          const c = await requireConn(ctx, "vercel");
          const repoFull = state(ctx).repoFullName ?? name;
          const p = await vc.createProject(c.token, name, repoFull, vc.vercelScopeFromAccount(c));
          created(ctx, `Vercel project ${p.name} (account ${c.label ?? "active"})`);
          return `project ${p.name} linked to ${repoFull} (account ${c.label ?? "active"})`;
        },
      },
      {
        label: "Deploy",
        needs: ["vercel"],
        run: async (ctx) => {
          const [name] = ctx.args;
          const c = await requireConn(ctx, "vercel");
          const d = await vc.deploy(c.token, name, "main", vc.vercelScopeFromAccount(c));
          created(ctx, `Vercel deployment ${d.id} (account ${c.label ?? "active"})`);
          return `deployment ${d.id} → https://${d.url} (${d.state}, account ${c.label ?? "active"})`;
        },
      },
    ],
  },
  {
    id: "site-launch",
    name: "Site launch",
    icon: "🌍",
    description: "Repo → Vercel deploy → point DNS at it. Needs Cloudflare enabled and connected.",
    argsHint: "<name> <domain>",
    mutating: true,
    requires: ["github", "vercel", "cloudflare"],
    steps: [
      {
        label: "Create GitHub repo",
        needs: ["github"],
        run: async (ctx) => {
          const [name] = ctx.args;
          const c = await requireConn(ctx, "github");
          const repo = await gh.createRepo(c as gh.GithubConn, name, { isPrivate: true, autoInit: true });
          state(ctx).repoFullName = repo.fullName;
          created(ctx, `GitHub repo ${repo.fullName} (account ${c.label ?? "active"})`);
          return `repo ${repo.fullName} (account ${c.label ?? "active"})`;
        },
      },
      {
        label: "Create Vercel project, attach domain + deploy",
        needs: ["vercel"],
        run: async (ctx) => {
          const [name, domain] = ctx.args;
          const c = await requireConn(ctx, "vercel");
          const p = await vc.createProject(c.token, name, state(ctx).repoFullName ?? name, vc.vercelScopeFromAccount(c));
          created(ctx, `Vercel project ${p.name} (account ${c.label ?? "active"})`);
          await vc.addDomain(c.token, name, domain, vc.vercelScopeFromAccount(c));
          created(ctx, `Vercel domain ${domain} on project ${name} (account ${c.label ?? "active"})`);
          const d = await vc.deploy(c.token, name, "main", vc.vercelScopeFromAccount(c));
          created(ctx, `Vercel deployment ${d.id} (account ${c.label ?? "active"})`);
          return `deploying → https://${d.url} (domain ${domain} attached)`;
        },
      },
      {
        label: "Add DNS record",
        needs: ["cloudflare"],
        run: async (ctx) => {
          const [, domain] = ctx.args;
          const c = await requireConn(ctx, "cloudflare");
          // Zone is the registrable domain; naive last-two-labels
          // derivation (multi-part suffixes like co.uk need the zone
          // named explicitly and will fail loudly here, pre-creation
          // of the record but after repo/project — see orphan list).
          const labels = domain.split(".");
          const zone = labels.slice(-2).join(".");
          const apex = labels.length === 2;
          const record = apex
            ? await cf.addDns(c.token, zone, "A", domain, "76.76.21.21", false)
            : await cf.addDns(c.token, zone, "CNAME", domain, "cname.vercel-dns.com", false);
          created(ctx, `Cloudflare DNS ${record.type} ${record.name} → ${record.content} (account ${c.label ?? "active"})`);
          return `DNS ${record.type} ${record.name} → ${record.content} (DNS-only)`;
        },
      },
      {
        label: "Verify DNS",
        run: async (ctx) => {
          const [, domain] = ctx.args;
          const apex = domain.split(".").length === 2;
          const check = await cf.dnsCheck(domain, apex ? "A" : "CNAME").catch(() => cf.dnsCheck(domain, "A"));
          return check.answers.length
            ? `${domain} resolves to ${check.answers[0]}`
            : `${domain} not resolving yet (DNS can take a few minutes)`;
        },
      },
    ],
  },
  {
    id: "morning",
    name: "Morning brief",
    icon: "☀️",
    description: "Status, connections, and the last 24h of activity.",
    argsHint: "",
    mutating: false,
    requires: [],
    steps: [
      {
        label: "System status",
        run: async () => {
          const { storageMode } = await import("./storage.js");
          const { vaultReady } = await import("./vault.js");
          return `storage ${storageMode()}, vault ${vaultReady() ? "ready" : "missing key"}`;
        },
      },
      {
        label: "Recent activity",
        run: async (ctx) => {
          const { listActivity } = await import("./store.js");
          // Fetch well past the display count, then filter to 24h —
          // fetching only 6 first undercounted busy days.
          const fetched = await listActivity(ctx.userId, 200);
          const rows = fetched.filter((a) => Date.now() - new Date(a.createdAt).getTime() < 24 * 3600 * 1000);
          const capped = fetched.length >= 200 && rows.length >= 200;
          if (!rows.length) return "nothing in the last 24h";
          const shown = rows
            .slice(0, 6)
            .map((a) => `${a.action}${a.detail ? ` — ${a.detail.slice(0, 50)}` : ""}`)
            .join(" | ");
          return `${capped ? "at least " : ""}${rows.length} event(s) in the last 24h: ${shown}`;
        },
      },
      {
        label: "Watches & alerts",
        run: async (ctx) => {
          const { listWatches, listAlerts } = await import("./store.js");
          const w = await listWatches(ctx.userId);
          const a = await listAlerts(ctx.userId);
          return `${w.length} watch(es) [${w.map((x) => x.repo).join(", ")}], ${a.length} alert rule(s)`;
        },
      },
    ],
  },
];

const WORKFLOW_ALIASES: Record<string, string> = {
  "health-check": "diagnose",
  healthcheck: "diagnose",
  health: "diagnose",
  "morning-brief": "morning",
  brief: "morning",
  shipit: "ship-it",
  "site-launch": "site-launch",
  sitelaunch: "site-launch",
  launch: "site-launch",
};

export function findWorkflow(idOrName: string): Workflow | undefined {
  const q = idOrName.toLowerCase().trim().replace(/[\s_]+/g, "-");
  const id = WORKFLOW_ALIASES[q] ?? q;
  return WORKFLOWS.find((w) => w.id === id || w.name.toLowerCase().replace(/\s+/g, "-") === q);
}

function shortId(): string {
  return randomHex(8);
}

function orphanNote(ctx: WorkflowCtx): string {
  const made = ctx.created ?? [];
  return made.length
    ? ` Created before this point and NOT rolled back: ${made.join("; ")}. Delete them manually if you don't want them.`
    : " Nothing was created.";
}


/** Audit a finished run: workflow, outcome, account labels. No tokens. */
async function auditWorkflow(wf: Workflow, ctx: WorkflowCtx, task: Task): Promise<void> {
  const accounts = Object.entries(ctx.accounts ?? {})
    .map(([provider, a]) => `${provider}/${a.label}`)
    .join(", ");
  await logAccountActivity(
    ctx.userId,
    wf.requires[0] ?? null,
    wf.requires[0] ? ctx.accounts?.[wf.requires[0]]?.label : undefined,
    `workflow.${wf.id}`,
    `${task.status}${accounts ? ` · accounts: ${accounts}` : ""}`
  ).catch(() => {});
}

/**
 * Run a workflow. Returns the finished task. `onProgress` fires after each
 * step so the caller can edit a live status message.
 *
 * Callers must confirm mutating workflows first (full plan); pass
 * skipRateLimit when the confirmation already consumed the destructive
 * bucket. Read-only workflows use the provider-calls bucket, never the
 * destructive one.
 */
export async function runWorkflow(
  wf: Workflow,
  ctx: WorkflowCtx,
  onProgress?: (task: Task) => void | Promise<void>,
  opts: { skipRateLimit?: boolean } = {}
): Promise<Task> {
  // Arg validation in preflight, before rate limits, tasks or resources.
  const check = validateWorkflowArgs(wf.id, ctx.args);
  if (!check.ok) {
    throw new Error(`Invalid arguments: ${check.errors.join("; ")}. Usage: ${check.usage}. Nothing was created.`);
  }
  ctx.args = check.args;
  ctx.state = {};
  ctx.created = [];

  if (!opts.skipRateLimit) {
    // Mutating runs bucket per user + provider + confirmed account
    // (first required provider); read-only runs keep the global bucket.
    const first = wf.requires[0];
    const limit = wf.mutating
      ? checkDestructiveLimit(ctx.userId, first, first ? ctx.accounts?.[first]?.accountId : undefined)
      : checkLimit(ctx.userId, "providerCalls");
    if (!limit.ok) throw new Error(`Slow down a little — try again in ${limit.retryAfterSec}s.`);
  }

  const task: Task = {
    id: shortId(),
    workflow: wf.id,
    args: ctx.args,
    status: "running",
    steps: wf.steps.map((s) => ({ label: s.label, status: "pending" })),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await saveTask(ctx.userId, task);
  await onProgress?.(task);

  // Preflight mutating workflows: if any required provider is missing or
  // held back, do not create half the resources and call it complete.
  if (wf.mutating) {
    const missing: string[] = [];
    for (const provider of wf.requires) {
      if (!providerEnabled(provider) || !(await ctx.conn(provider))) missing.push(provider);
    }
    if (missing.length) {
      for (const record of task.steps) {
        record.status = "skipped";
        record.detail = `needs ${missing.join(", ")} — connect/enable first, nothing was created`;
      }
      task.status = "partial";
      task.updatedAt = new Date().toISOString();
      await saveTask(ctx.userId, task);
      await auditWorkflow(wf, ctx, task);
      await onProgress?.(task);
      return task;
    }
  }

  let skippedAny = false;
  for (let i = 0; i < wf.steps.length; i++) {
    const step = wf.steps[i];
    const record: TaskStep = task.steps[i];

    // Skip steps whose providers aren't connected — the run still finishes.
    const missing: string[] = [];
    for (const p of step.needs ?? []) {
      if (!(await ctx.conn(p))) missing.push(p);
    }
    if (missing.length) {
      skippedAny = true;
      record.status = "skipped";
      record.detail = `needs ${missing.join(", ")} — /connect ${missing[0]} first`;
      task.updatedAt = new Date().toISOString();
      await saveTask(ctx.userId, task);
      await onProgress?.(task);
      continue;
    }

    record.status = "running";
    task.updatedAt = new Date().toISOString();
    await onProgress?.(task);
    try {
      ctx.note(`${step.label}…`);
      record.detail = await step.run(ctx);
      record.status = "done";
    } catch (err) {
      record.status = "failed";
      record.detail = `${redactSecrets((err as Error).message)}${wf.mutating ? orphanNote(ctx) : ""}`;
      // Later steps never ran; say so instead of leaving them pending.
      for (let j = i + 1; j < task.steps.length; j++) {
        if (task.steps[j].status === "pending") {
          task.steps[j].status = "skipped";
          task.steps[j].detail = "not run (earlier step failed)";
        }
      }
      task.status = "failed";
      task.updatedAt = new Date().toISOString();
      await saveTask(ctx.userId, task);
      await auditWorkflow(wf, ctx, task);
      await onProgress?.(task);
      return task;
    }
    task.updatedAt = new Date().toISOString();
    await saveTask(ctx.userId, task);
    await onProgress?.(task);
  }

  task.status = skippedAny ? "partial" : "done";
  await auditWorkflow(wf, ctx, task);
  if (skippedAny && wf.mutating && (ctx.created?.length ?? 0) > 0) {
    const last = [...task.steps].reverse().find((s) => s.status === "skipped");
    if (last) last.detail = `${last.detail ?? ""}${orphanNote(ctx)}`;
  }
  task.updatedAt = new Date().toISOString();
  await saveTask(ctx.userId, task);
  await onProgress?.(task);
  return task;
}

export function renderTask(task: Task, now: number = Date.now()): string {
  const stuck = isTaskStuck(task, now);
  const icon = { pending: "⚪", running: stuck ? "⚠️" : "🔄", done: "✅", failed: "❌", skipped: "⏭" } as const;
  const head =
    task.status === "done"
      ? "✅ Workflow complete"
      : task.status === "partial"
        ? "⚠️ Workflow partially complete (some steps skipped)"
        : task.status === "failed"
          ? "❌ Workflow failed"
          : stuck
            ? "⚠️ Workflow stuck (no progress for over 15 minutes — it will be marked failed; check /tasks)"
            : "🔄 Running workflow";
  const lines = [`${head} — <b>${escapeHtml(task.workflow)}</b>`, ""];
  for (const s of task.steps) {
    lines.push(`${icon[s.status]} ${escapeHtml(s.label)}${s.detail ? ` — ${escapeHtml(s.detail)}` : ""}`);
  }
  return lines.join("\n");
}
