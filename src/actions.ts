/**
 * Action registry — the declarative catalogue of everything Tandem can
 * do, as data: name, provider, destructive flag, confirmation style,
 * description and an argument schema.
 *
 * This is LLM-readiness, not an LLM: nothing here calls a model, and
 * execution still goes through the existing command handlers with
 * their confirmations. The registry exists so help text, NLP phrases
 * and a future planner all read one source of truth instead of three
 * drifting lists. `phase2` marks actions landing with the
 * multi-account / everything phase; `gatedBy` marks providers that
 * only register when their ENABLE_* flag is on.
 */

export type ActionProvider = "github" | "vercel" | "cloudflare" | "render" | "tandem" | "workflow";
export type ConfirmStyle = "none" | "button" | "type" | "dispatcher";
export type ArgType = "string" | "number" | "boolean" | "enum" | "string[]";

export interface ActionArg {
  name: string;
  type: ArgType;
  required: boolean;
  description?: string;
  /** Allowed values when type is "enum". */
  values?: string[];
}

export interface ActionDef {
  /** Stable dotted name, e.g. "vercel.preview_deploy". Unique. */
  name: string;
  /** Slash/NLP command that executes it, e.g. "preview-deploy". */
  command: string;
  provider: ActionProvider;
  /**
   * True when the action creates, changes, deletes, publishes, spends
   * money or retargets future actions. Destructive actions always
   * confirm (button, type-to-confirm, or the NLP dispatcher echo).
   */
  destructive: boolean;
  confirm: ConfirmStyle;
  description: string;
  args: ActionArg[];
  /** Landing with phase 2 (multi-account / everything). */
  phase2?: boolean;
  /** Provider only registers when this env flag is "true". */
  gatedBy?: "ENABLE_CLOUDFLARE" | "ENABLE_RENDER";
}

const s = (name: string, required = true, description?: string): ActionArg => ({
  name,
  type: "string",
  required,
  description,
});
const n = (name: string, required = true, description?: string): ActionArg => ({
  name,
  type: "number",
  required,
  description,
});
const e = (name: string, values: string[], required = true, description?: string): ActionArg => ({
  name,
  type: "enum",
  required,
  values,
  description,
});
const repo = s("repo", true, "owner/name");
const project = s("project", true, "Vercel project name");
const service = s("service", true, "Render service name or id");
const zone = s("zone", true, "Cloudflare zone (domain)");

export const ACTIONS: ActionDef[] = [
  // ── Tandem itself: accounts, connections, monitoring ─────────────
  { name: "tandem.connect", command: "connect", provider: "tandem", destructive: false, confirm: "none",
    description: "Connect a provider account (OAuth login or pasted token); adds an account slot.",
    args: [e("provider", ["github", "vercel", "cloudflare", "render"])] },
  { name: "tandem.connections", command: "connections", provider: "tandem", destructive: false, confirm: "none",
    description: "List every connected account per provider, active one marked.", args: [] },
  { name: "tandem.accounts", command: "accounts", provider: "tandem", destructive: false, confirm: "none",
    description: "List accounts for one provider with labels and the active marker.",
    args: [e("provider", ["github", "vercel", "cloudflare", "render"], false)], phase2: true },
  { name: "tandem.account_use", command: "account-use", provider: "tandem", destructive: true, confirm: "button",
    description: "Switch the active account for a provider; later commands and confirmations target it.",
    args: [e("provider", ["github", "vercel", "cloudflare", "render"]), s("account", true, "account label or id")],
    phase2: true },
  { name: "tandem.disconnect", command: "disconnect", provider: "tandem", destructive: true, confirm: "button",
    description: "Delete one connected account's stored credential; other accounts stay.",
    args: [e("provider", ["github", "vercel", "cloudflare", "render"]), s("account", false, "account label or id; default active")] },
  { name: "tandem.reconnect", command: "reconnect", provider: "tandem", destructive: true, confirm: "button",
    description: "Clear the active account for a provider so it can be linked again.",
    args: [e("provider", ["github", "vercel", "cloudflare", "render"])] },
  { name: "tandem.status", command: "status", provider: "tandem", destructive: false, confirm: "none",
    description: "System and connection status.", args: [] },
  { name: "tandem.activity", command: "activity", provider: "tandem", destructive: false, confirm: "none",
    description: "Recent activity / audit trail, optionally a time window like 24h or 7d.",
    args: [s("window", false, "e.g. 24h, 7d, or a count")] },
  { name: "tandem.history", command: "history", provider: "tandem", destructive: false, confirm: "none",
    description: "Workflow runs and recent activity.", args: [] },
  { name: "tandem.tasks", command: "tasks", provider: "tandem", destructive: false, confirm: "none",
    description: "Workflow task list with step progress.", args: [] },
  { name: "tandem.permissions", command: "permissions", provider: "tandem", destructive: false, confirm: "none",
    description: "What access each provider connection holds.", args: [] },
  { name: "tandem.integration", command: "integration", provider: "tandem", destructive: false, confirm: "none",
    description: "Integration status and accounts for one provider.",
    args: [e("provider", ["github", "vercel", "cloudflare", "render"], false)] },
  { name: "tandem.watch", command: "watch", provider: "tandem", destructive: true, confirm: "button",
    description: "Watch a GitHub repo: installs a webhook, enables alerts and notifications.",
    args: [repo, { name: "events", type: "string[]", required: false }] },
  { name: "tandem.unwatch", command: "unwatch", provider: "tandem", destructive: true, confirm: "button",
    description: "Stop watching a repo; removes the webhook if nobody else watches it.", args: [repo] },
  { name: "tandem.alerts", command: "alerts", provider: "tandem", destructive: false, confirm: "none",
    description: "List alert rules for watched repos.", args: [] },
  { name: "tandem.alert_add", command: "alerts", provider: "tandem", destructive: false, confirm: "none",
    description: "Add an alert rule for an event type.", args: [s("event")] },
  { name: "tandem.alert_remove", command: "alerts", provider: "tandem", destructive: true, confirm: "button",
    description: "Remove an alert rule.", args: [s("event")] },
  { name: "tandem.notifications", command: "notifications", provider: "tandem", destructive: false, confirm: "none",
    description: "Show or toggle watch alerts and the daily digest.",
    args: [e("toggle", ["on", "off"], false)] , phase2: true },
  { name: "tandem.digest", command: "digest", provider: "tandem", destructive: false, confirm: "none",
    description: "Show or toggle the daily 08:00 UTC digest.", args: [e("toggle", ["on", "off"], false)] },

  // ── GitHub ────────────────────────────────────────────────────────
  { name: "github.repos", command: "repos", provider: "github", destructive: false, confirm: "none",
    description: "List repositories of the active GitHub account.", args: [n("page", false)] },
  { name: "github.repo", command: "repo", provider: "github", destructive: false, confirm: "none",
    description: "Repository details.", args: [repo] },
  { name: "github.create_repo", command: "create-repo", provider: "github", destructive: true, confirm: "button",
    description: "Create a repository (public creation asks to confirm).",
    args: [s("name"), e("visibility", ["private", "public"], false), s("description", false)] },
  { name: "github.repo_delete", command: "repo-delete", provider: "github", destructive: true, confirm: "type",
    description: "Delete a repository. Type-to-confirm the exact owner/name.", args: [repo] },
  { name: "github.repo_edit", command: "repo-edit", provider: "github", destructive: true, confirm: "button",
    description: "Edit repository description or visibility.",
    args: [repo, s("field"), s("value", false)] },
  { name: "github.file", command: "file", provider: "github", destructive: false, confirm: "none",
    description: "Read a file from a repo.", args: [repo, s("path"), s("ref", false)] },
  { name: "github.commit_file", command: "commit", provider: "github", destructive: true, confirm: "button",
    description: "Commit a file change to a repo.", args: [repo, s("path"), s("message", false)] },
  { name: "github.branches", command: "branches", provider: "github", destructive: false, confirm: "none",
    description: "List branches.", args: [repo] },
  { name: "github.branch", command: "branch", provider: "github", destructive: true, confirm: "button",
    description: "Create a branch.", args: [repo, s("branch"), s("from", false, "source branch")] },
  { name: "github.commits", command: "commits", provider: "github", destructive: false, confirm: "none",
    description: "Recent commits.", args: [repo, s("branch", false)] },
  { name: "github.commit_info", command: "commit-info", provider: "github", destructive: false, confirm: "none",
    description: "One commit's details.", args: [repo, s("sha")] },
  { name: "github.prs", command: "prs", provider: "github", destructive: false, confirm: "none",
    description: "List pull requests.", args: [repo] },
  { name: "github.pr_view", command: "pr", provider: "github", destructive: false, confirm: "none",
    description: "View a pull request.", args: [repo, n("number")] },
  { name: "github.pr_comment", command: "pr", provider: "github", destructive: true, confirm: "dispatcher",
    description: "Post a public comment on a pull request.", args: [repo, n("number"), s("text")] },
  { name: "github.pr_close", command: "pr", provider: "github", destructive: true, confirm: "button",
    description: "Close or reopen a pull request.", args: [repo, n("number"), e("state", ["close", "reopen"])] },
  { name: "github.pr_merge", command: "pr", provider: "github", destructive: true, confirm: "button",
    description: "Merge a pull request.", args: [repo, n("number")] },
  { name: "github.issues", command: "issues", provider: "github", destructive: false, confirm: "none",
    description: "List issues.", args: [repo] },
  { name: "github.issue_view", command: "issue", provider: "github", destructive: false, confirm: "none",
    description: "View an issue.", args: [repo, n("number")] },
  { name: "github.issue_comment", command: "issue", provider: "github", destructive: true, confirm: "dispatcher",
    description: "Post a public comment on an issue.", args: [repo, n("number"), s("text")] },
  { name: "github.issue_close", command: "issue", provider: "github", destructive: true, confirm: "button",
    description: "Close or reopen an issue.", args: [repo, n("number"), e("state", ["close", "reopen"])] },
  { name: "github.releases", command: "releases", provider: "github", destructive: false, confirm: "none",
    description: "List releases.", args: [repo] },
  { name: "github.release_create", command: "release", provider: "github", destructive: true, confirm: "button",
    description: "Create a release.", args: [repo, s("tag"), s("name", false)] },
  { name: "github.workflow_run", command: "workflow", provider: "github", destructive: true, confirm: "button",
    description: "Trigger a GitHub Actions workflow.", args: [repo, s("workflow"), s("ref", false)] },
  { name: "github.runs", command: "runs", provider: "github", destructive: false, confirm: "none",
    description: "Recent Actions runs.", args: [repo] },
  { name: "github.run_cancel", command: "workflow", provider: "github", destructive: true, confirm: "button",
    description: "Cancel an Actions run.", args: [repo, n("runId")] },
  { name: "github.run_rerun", command: "workflow", provider: "github", destructive: true, confirm: "button",
    description: "Re-run an Actions run.", args: [repo, n("runId")] },
  { name: "github.collaborators", command: "collaborators", provider: "github", destructive: false, confirm: "none",
    description: "List repository collaborators.", args: [repo] },
  { name: "github.search", command: "search", provider: "github", destructive: false, confirm: "none",
    description: "Search GitHub repositories.", args: [s("query")] },
  { name: "github.star", command: "star", provider: "github", destructive: true, confirm: "dispatcher",
    description: "Star a repository (public).", args: [repo] },
  { name: "github.unstar", command: "unstar", provider: "github", destructive: false, confirm: "none",
    description: "Remove your star.", args: [repo] },
  { name: "github.fork", command: "fork", provider: "github", destructive: true, confirm: "dispatcher",
    description: "Fork a repository into the active account.", args: [repo] },

  // ── Vercel ────────────────────────────────────────────────────────
  { name: "vercel.projects", command: "projects", provider: "vercel", destructive: false, confirm: "none",
    description: "List projects of the active Vercel account/scope.", args: [] },
  { name: "vercel.project", command: "project", provider: "vercel", destructive: false, confirm: "none",
    description: "Project details.", args: [project] },
  { name: "vercel.create_project", command: "create-project", provider: "vercel", destructive: true, confirm: "button",
    description: "Create a project, optionally linked to a GitHub repo.",
    args: [s("name"), s("repo", false, "owner/name")] },
  { name: "vercel.project_delete", command: "project-delete", provider: "vercel", destructive: true, confirm: "type",
    description: "Delete a project. Type-to-confirm the exact name.", args: [project] },
  { name: "vercel.deploy", command: "deploy", provider: "vercel", destructive: true, confirm: "button",
    description: "Deploy a project to production from a ref.", args: [project, s("ref", false, "branch, default main")] },
  { name: "vercel.preview_deploy", command: "deploy", provider: "vercel", destructive: true, confirm: "button",
    description: "Deploy a project to a preview URL, not production.",
    args: [project, s("ref", false, "branch, default main")], phase2: true },
  { name: "vercel.redeploy", command: "redeploy", provider: "vercel", destructive: true, confirm: "button",
    description: "Redeploy an existing deployment.", args: [s("deploymentId")] },
  { name: "vercel.deployments", command: "deployments", provider: "vercel", destructive: false, confirm: "none",
    description: "List deployments, optionally for one project.", args: [s("project", false, "Vercel project name")] },
  { name: "vercel.deployment", command: "deployment", provider: "vercel", destructive: false, confirm: "none",
    description: "Deployment details and state.", args: [s("deploymentId")] },
  { name: "vercel.deployment_cancel", command: "deployment-cancel", provider: "vercel", destructive: true, confirm: "button",
    description: "Cancel a running deployment.", args: [s("deploymentId")] },
  { name: "vercel.promote", command: "promote", provider: "vercel", destructive: true, confirm: "button",
    description: "Promote a deployment to production (also the rollback path).", args: [s("deploymentId")] },
  { name: "vercel.logs", command: "logs", provider: "vercel", destructive: false, confirm: "none",
    description: "Recent logs for a deployment.", args: [s("deploymentId"), e("mode", ["runtime", "build"], false)] },
  { name: "vercel.env_list", command: "env", provider: "vercel", destructive: false, confirm: "none",
    description: "List env var keys for a project (values never shown).", args: [project] },
  { name: "vercel.env_set", command: "env", provider: "vercel", destructive: true, confirm: "button",
    description: "Set an env var; the value is collected privately, never in the command.",
    args: [project, s("key")] },
  { name: "vercel.env_remove", command: "env", provider: "vercel", destructive: true, confirm: "button",
    description: "Remove an env var.", args: [project, s("key")] },
  { name: "vercel.domains", command: "domains", provider: "vercel", destructive: false, confirm: "none",
    description: "List domains on a project.", args: [project] },
  { name: "vercel.domain_add", command: "domains", provider: "vercel", destructive: true, confirm: "button",
    description: "Attach a domain to a project.", args: [project, s("domain")] },
  { name: "vercel.domain_remove", command: "domain-remove", provider: "vercel", destructive: true, confirm: "button",
    description: "Remove a domain from a project.", args: [project, s("domain")] },
  { name: "vercel.team", command: "vercel-team", provider: "vercel", destructive: false, confirm: "none",
    description: "Show or set the team scope bound to the active Vercel account.",
    args: [s("team", false, "team id/slug, or personal")] },

  // ── Cloudflare (gated) ────────────────────────────────────────────
  { name: "cloudflare.zones", command: "zones", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List zones of the active Cloudflare account.", args: [], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.zone", command: "zone", provider: "cloudflare", destructive: false, confirm: "none",
    description: "Zone details.", args: [zone], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.dns_list", command: "dns", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List DNS records in a zone.", args: [zone], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.dns_add", command: "dns-add", provider: "cloudflare", destructive: true, confirm: "button",
    description: "Add a DNS record.",
    args: [zone, e("type", ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA"]), s("name"), s("content")],
    gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.dns_update", command: "dns-update", provider: "cloudflare", destructive: true, confirm: "button",
    description: "Update a DNS record.",
    args: [zone, s("recordId"), e("type", ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA"]), s("name"), s("content")],
    gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.dns_delete", command: "dns-delete", provider: "cloudflare", destructive: true, confirm: "button",
    description: "Delete a DNS record.", args: [zone, s("recordId")], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.dns_import", command: "dns-import", provider: "cloudflare", destructive: true, confirm: "button",
    description: "Import DNS records from pasted lines.", args: [zone], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.dns_check", command: "dns-check", provider: "cloudflare", destructive: false, confirm: "none",
    description: "Check public DNS resolution (no account needed).",
    args: [s("domain"), s("type", false)], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.zone_settings", command: "zone-settings", provider: "cloudflare", destructive: false, confirm: "none",
    description: "Zone settings overview.", args: [zone], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.purge", command: "purge", provider: "cloudflare", destructive: true, confirm: "button",
    description: "Purge the entire cache for a zone.", args: [zone], gatedBy: "ENABLE_CLOUDFLARE" },
  { name: "cloudflare.workers", command: "workers", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List Workers scripts on the active Cloudflare account.", args: [],
    gatedBy: "ENABLE_CLOUDFLARE", phase2: true },
  { name: "cloudflare.pages", command: "pages", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List Pages projects.", args: [], gatedBy: "ENABLE_CLOUDFLARE", phase2: true },
  { name: "cloudflare.r2", command: "r2", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List R2 buckets.", args: [], gatedBy: "ENABLE_CLOUDFLARE", phase2: true },
  { name: "cloudflare.kv", command: "kv", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List KV namespaces.", args: [], gatedBy: "ENABLE_CLOUDFLARE", phase2: true },
  { name: "cloudflare.d1", command: "d1", provider: "cloudflare", destructive: false, confirm: "none",
    description: "List D1 databases.", args: [], gatedBy: "ENABLE_CLOUDFLARE", phase2: true },
  { name: "cloudflare.security_level", command: "security-level", provider: "cloudflare", destructive: true, confirm: "button",
    description: "Read or set zone security level.", args: [zone, s("level", false)], gatedBy: "ENABLE_CLOUDFLARE", phase2: true },
  { name: "cloudflare.analytics", command: "analytics", provider: "cloudflare", destructive: false, confirm: "none",
    description: "Zone analytics summary.", args: [zone, n("days", false)], gatedBy: "ENABLE_CLOUDFLARE", phase2: true },

  // ── Render (gated) ────────────────────────────────────────────────
  { name: "render.services", command: "services", provider: "render", destructive: false, confirm: "none",
    description: "List services of the active Render account.", args: [], gatedBy: "ENABLE_RENDER" },
  { name: "render.service", command: "service", provider: "render", destructive: false, confirm: "none",
    description: "Service details.", args: [service], gatedBy: "ENABLE_RENDER" },
  { name: "render.service_status", command: "service-status", provider: "render", destructive: false, confirm: "none",
    description: "Service status and latest deploy.", args: [service], gatedBy: "ENABLE_RENDER" },
  { name: "render.create_service", command: "create-service", provider: "render", destructive: true, confirm: "button",
    description: "Create a service from a repo.", args: [s("name"), s("repo", false)], gatedBy: "ENABLE_RENDER" },
  { name: "render.restart", command: "restart", provider: "render", destructive: true, confirm: "button",
    description: "Restart a service.", args: [service], gatedBy: "ENABLE_RENDER" },
  { name: "render.service_scale", command: "scale", provider: "render", destructive: true, confirm: "button",
    description: "Scale a service to N instances (can change cost).",
    args: [service, n("instances")], gatedBy: "ENABLE_RENDER", phase2: true },
  { name: "render.service_suspend", command: "suspend", provider: "render", destructive: true, confirm: "button",
    description: "Suspend a service.", args: [service], gatedBy: "ENABLE_RENDER", phase2: true },
  { name: "render.service_resume", command: "resume", provider: "render", destructive: true, confirm: "button",
    description: "Resume a suspended service.", args: [service], gatedBy: "ENABLE_RENDER", phase2: true },
  { name: "render.service_logs", command: "service-logs", provider: "render", destructive: false, confirm: "none",
    description: "Recent logs for a service.", args: [service], gatedBy: "ENABLE_RENDER", phase2: true },
  { name: "render.service_deploys", command: "service-deploys", provider: "render", destructive: false, confirm: "none",
    description: "Recent deploys for a service.", args: [service], gatedBy: "ENABLE_RENDER", phase2: true },
  { name: "render.service_env", command: "service-env", provider: "render", destructive: false, confirm: "none",
    description: "List env var keys for a service (values never shown).", args: [service],
    gatedBy: "ENABLE_RENDER", phase2: true },

  // ── Workflows ─────────────────────────────────────────────────────
  { name: "workflow.diagnose", command: "diagnose", provider: "workflow", destructive: false, confirm: "none",
    description: "Health check: storage, vault, every connected account validated.", args: [] },
  { name: "workflow.morning", command: "run", provider: "workflow", destructive: false, confirm: "none",
    description: "Morning brief: status, last 24h activity, watches and alerts.", args: [] },
  { name: "workflow.ship_it", command: "run", provider: "workflow", destructive: true, confirm: "button",
    description: "Create GitHub repo, Vercel project and production deploy; full plan confirmed first.",
    args: [s("name"), e("visibility", ["private", "public"], false)] },
  { name: "workflow.site_launch", command: "run", provider: "workflow", destructive: true, confirm: "button",
    description: "Repo, Vercel deploy, domain and Cloudflare DNS; full plan confirmed first.",
    args: [s("name"), s("domain")], gatedBy: "ENABLE_CLOUDFLARE" },
];

// ── Helpers ─────────────────────────────────────────────────────────

const BY_NAME = new Map(ACTIONS.map((a) => [a.name, a]));

export function actionByName(name: string): ActionDef | undefined {
  return BY_NAME.get(name);
}

export function actionsForProvider(provider: ActionProvider): ActionDef[] {
  return ACTIONS.filter((a) => a.provider === provider);
}

export function actionsForCommand(command: string): ActionDef[] {
  return ACTIONS.filter((a) => a.command === command);
}

export function destructiveActions(): ActionDef[] {
  return ACTIONS.filter((a) => a.destructive);
}

export function isDestructive(name: string): boolean {
  return BY_NAME.get(name)?.destructive ?? true; // unknown = treat as destructive
}

/** One-line help entries, optionally for one provider. */
export function actionHelpLines(provider?: ActionProvider): string[] {
  return (provider ? actionsForProvider(provider) : ACTIONS).map(
    (a) => `/${a.command} — ${a.description}${a.destructive ? " (asks first)" : ""}`
  );
}

/**
 * Validate an args object against an action's schema (data only; the
 * handler still validates targets against the provider). Returns a
 * list of problems; empty means valid.
 */
export function validateActionArgs(name: string, args: Record<string, unknown>): string[] {
  const action = BY_NAME.get(name);
  if (!action) return [`unknown action "${name}"`];
  const errors: string[] = [];
  const known = new Set(action.args.map((a) => a.name));
  for (const key of Object.keys(args)) {
    if (!known.has(key)) errors.push(`unknown argument "${key}" for ${name}`);
  }
  for (const arg of action.args) {
    const value = args[arg.name];
    if (value === undefined || value === null || value === "") {
      if (arg.required) errors.push(`missing required argument "${arg.name}"`);
      continue;
    }
    if (arg.type === "string" && typeof value !== "string") errors.push(`"${arg.name}" must be a string`);
    if (arg.type === "number" && (typeof value !== "number" || !Number.isFinite(value)))
      errors.push(`"${arg.name}" must be a number`);
    if (arg.type === "boolean" && typeof value !== "boolean") errors.push(`"${arg.name}" must be a boolean`);
    if (arg.type === "string[]" && !(Array.isArray(value) && value.every((v) => typeof v === "string")))
      errors.push(`"${arg.name}" must be a list of strings`);
    if (arg.type === "enum" && !(typeof value === "string" && (arg.values ?? []).includes(value)))
      errors.push(`"${arg.name}" must be one of: ${(arg.values ?? []).join(", ")}`);
  }
  return errors;
}

/** Structural integrity of the registry itself; empty means sound. */
export function validateRegistry(actions: ActionDef[] = ACTIONS): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const a of actions) {
    if (names.has(a.name)) problems.push(`duplicate action name "${a.name}"`);
    names.add(a.name);
    if (!a.command) problems.push(`${a.name}: missing command`);
    if (!a.description) problems.push(`${a.name}: missing description`);
    if (a.destructive && a.confirm === "none")
      problems.push(`${a.name}: destructive but confirm is "none"`);
    const argNames = new Set<string>();
    for (const arg of a.args) {
      if (argNames.has(arg.name)) problems.push(`${a.name}: duplicate arg "${arg.name}"`);
      argNames.add(arg.name);
      if (arg.type === "enum" && !(arg.values && arg.values.length))
        problems.push(`${a.name}: enum arg "${arg.name}" has no values`);
    }
  }
  return problems;
}
