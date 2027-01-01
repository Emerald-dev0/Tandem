/**
 * Phase 7 — deterministic natural-language understanding.
 *
 * Every recognized phrase maps to exactly one slash command with parsed
 * args. Nothing is guessed: strong regex matches win, weak keyword
 * matches only suggest, everything else falls through to the help hint.
 * This keeps execution deterministic (PRD requirement) while letting
 * users just talk.
 *
 * Safety rules:
 * - Public writes whose handlers do not confirm (star, fork, PR/issue
 *   comment) are flagged requiresConfirm; the dispatcher must show
 *   the echo and get an explicit Confirm tap before executing.
 *   Close/reopen/delete/promote/purge/restart/DNS-add handlers
 *   confirm themselves, so they are not flagged (no double confirm).
 * - Held-back providers (Cloudflare/Render) are flagged with
 *   heldBackProvider and comingSoon reflects providerEnabled at parse
 *   time, so the dispatcher replies coming-soon only while disabled
 *   and routes to the real handler once enabled.
 * - Bare verbs/nouns ("clear", "search", "run", "projects") never
 *   execute; they need an object or fall through to a suggestion.
 */

import { providerEnabled } from "./config.js";

export interface NlpResult {
  /** Slash-command style name, e.g. "repos", "create_repo". */
  command: string;
  args: string[];
  confidence: "exact" | "likely";
  echo: string; // what we tell the user we understood
  /** Dispatcher must confirm with the user before executing. */
  requiresConfirm?: boolean;
  /** Set for Cloudflare/Render phrases. */
  heldBackProvider?: "cloudflare" | "render";
  /** True when heldBackProvider is currently disabled. */
  comingSoon?: boolean;
}

interface Rule {
  re: RegExp;
  build: (m: RegExpMatchArray) => NlpResult;
}

function heldBack(
  provider: "cloudflare" | "render",
  command: string,
  args: string[],
  echo: string,
  requiresConfirm = false
): NlpResult {
  const enabled = providerEnabled(provider);
  return {
    command,
    args,
    confidence: "exact",
    echo: enabled ? echo : `${provider === "cloudflare" ? "Cloudflare" : "Render"} support is coming soon (${echo})`,
    heldBackProvider: provider,
    comingSoon: !enabled,
    ...(requiresConfirm ? { requiresConfirm: true } : {}),
  };
}

const WORKFLOW_IDS = ["diagnose", "ship-it", "site-launch", "morning"];

const RULES: Rule[] = [
  // Health check / diagnose first, so "run health check" is a workflow,
  // not a workflow literally called "health".
  {
    re: /^(?:run|start|execute|do|perform)?\s*(?:a\s+)?(?:health\s*check|diagnose|diagnostics)$/i,
    build: () => ({ command: "run", args: ["diagnose"], confidence: "exact", echo: "run the diagnose workflow (health check)" }),
  },
  {
    re: /^(?:run|start|execute)?\s*(?:the\s+)?morning\s+brief$/i,
    build: () => ({ command: "run", args: ["morning"], confidence: "exact", echo: "run the morning brief workflow" }),
  },
  {
    re: /^(?:hey |hi |please |can you |could you )*(?:show|list|see|get|what(?:'s| is)|my)\s*(?:all\s+)?(?:my\s+|git\s*hub\s+)?repos(?:itories)?\s*(?:page\s*(\d+))?$/i,
    build: (m) => ({ command: "repos", args: m[1] ? [m[1]] : [], confidence: "exact", echo: "list your repositories" }),
  },
  {
    re: /^(?:create|make|new|spin up)\s+(?:a\s+)?(private\s+|public\s+)?repo(?:sitory)?\s*(?:called|named)?\s*([\w./-]+)\s*(?:with description\s+(.+))?$/i,
    build: (m) => ({
      command: "create_repo",
      args: [m[2], (m[1] ?? "private").trim().toLowerCase(), m[3] ?? ""],
      confidence: "exact",
      echo: `create a ${(m[1] ?? "private (default)").trim()} repo called ${m[2]}${(m[1] ?? "").includes("public") ? " (public — will ask to confirm)" : ""}`,
    }),
  },
  {
    re: /^(?:deploy|ship)\s+(?:my\s+)?(?!(?:it|this|that|the|a)$)([\w./-]+)(?:\s+(?:to|on)\s+(vercel|render))?(?:\s+(?:from|branch)\s+([\w./-]+))?$/i,
    build: (m) => ({
      command: "deploy",
      args: [m[2] ? m[2].toLowerCase() : "vercel", m[1], m[3] ?? "main"],
      confidence: "exact",
      echo:
        `deploy ${m[1]} to ${m[2] ? m[2].toLowerCase() : "Vercel (default)"} ` +
        `from branch ${m[3] ?? "main (default)"} to production (will ask to confirm)`,
    }),
  },
  {
    re: /^(?:show|list|get)\s+(?:recent\s+)?deployments?(?:\s+for\s+([\w./-]+))?(?:\s+on\s+(vercel|render))?$/i,
    build: (m) => ({
      command: "deployments",
      args: [m[2] ? m[2].toLowerCase() : "vercel", m[1] ?? ""],
      confidence: "exact",
      echo: `list deployments${m[1] ? ` for ${m[1]}` : ""} on ${m[2] ? m[2].toLowerCase() : "Vercel (default)"}`,
    }),
  },
  {
    re: /^(?:show|list|get|my)\s+(?:my\s+)?projects?$/i,
    build: () => ({ command: "projects", args: [], confidence: "exact", echo: "list your projects" }),
  },
  {
    re: /^(?:show|list|get|my)\s+(?:my\s+)?(?:cloudflare\s+)?zones?$/i,
    build: () => heldBack("cloudflare", "zones", [], "list your Cloudflare zones"),
  },
  {
    re: /^(?:show|list|get)\s+(?:dns|records)(?:\s+(?:for|on)\s+([\w.-]+\.[\w.-]+))$/i,
    build: (m) => heldBack("cloudflare", "dns", [m[1]], `list DNS records for ${m[1]}`),
  },
  {
    re: /^(?:add|create)\s+(?:dns\s+|a\s+)?(A|AAAA|CNAME|TXT|MX)\s+(?:record\s+)?([\w.-]+)\s+(?:to\s+|pointing to\s+|with\s+)?(\S+)\s*(?:on\s+([\w.-]+))?$/i,
    build: (m) =>
      heldBack(
        "cloudflare",
        "dns-add",
        [m[4] ?? m[2].split(".").slice(-2).join("."), m[1].toUpperCase(), m[2], m[3]],
        `add a ${m[1].toUpperCase()} record ${m[2]} → ${m[3]} (will ask to confirm)`
      ),
  },
  {
    // Bare "clear" must never purge: cache/cdn context AND a domain
    // are both required.
    re: /^(?:purge|flush|clear)\s+(?:the\s+)?(?:cache|cdn)\s+for\s+([\w.-]+\.[\w.-]+)$/i,
    build: (m) => heldBack("cloudflare", "purge", [m[1]], `purge the entire cache for ${m[1]} (will ask to confirm)`),
  },
  {
    re: /^(?:show|list|get|my)\s+(?:my\s+)?(?:render\s+)?services?$/i,
    build: () => heldBack("render", "services", [], "list your Render services"),
  },
  {
    re: /^(?:restart|bounce|reboot)\s+(?:the\s+)?(?:service\s+)?(?!(?:service|the|it|this|that)$)([\w-]+)$/i,
    build: (m) => heldBack("render", "restart", [m[1]], `restart service ${m[1]} (will ask to confirm)`),
  },
  {
    re: /^(?:what(?:'s| is)|show|get)\s+(?:the\s+)?(?:status|health)$/i,
    build: () => ({ command: "status", args: [], confidence: "exact", echo: "show system status" }),
  },
  {
    re: /^(?:connect|link|auth(?:enticate)?)\s+(github|vercel|cloudflare|render)\s*$/i,
    build: (m) => {
      const provider = m[1].toLowerCase();
      if (provider === "cloudflare" || provider === "render") {
        return heldBack(provider, "connect", [provider], `connect ${provider}`);
      }
      return { command: "connect", args: [provider], confidence: "exact", echo: `connect ${provider}` };
    },
  },
  {
    re: /^(?:what(?:'s| is)?\s+)?(?:my\s+)?(?:recent\s+)?activity(?:\s+in\s+the\s+last\s+(\d+)\s*(h|hours?|d|days?)|\s+(today|this week))?$/i,
    build: (m) => {
      let timeframe: string | null = null;
      if (m[1]) timeframe = `${m[1]}${m[2].startsWith("d") ? "d" : "h"}`;
      else if (m[3] === "today") timeframe = "24h";
      else if (m[3] === "this week") timeframe = "7d";
      return {
        command: "activity",
        args: timeframe ? [timeframe] : [],
        confidence: "exact",
        echo: timeframe ? `show activity from the last ${timeframe}` : "show recent activity",
      };
    },
  },
  {
    re: /^(?:help|what can you do|commands?|how do i)$/i,
    build: () => ({ command: "help", args: [], confidence: "exact", echo: "show help" }),
  },
  {
    // Only known workflows run; "run <anything>" no longer executes.
    re: /^(?:run|start|execute)\s+(?:the\s+)?(?:workflow\s+)?(diagnose|ship-it|site-launch|morning)(?:\s+(.+))?$/i,
    build: (m) => {
      const id = m[1].toLowerCase();
      const rest = m[2] ? m[2].split(/\s+/).filter(Boolean) : [];
      return {
        command: "run",
        args: [id, ...rest],
        confidence: "exact",
        echo: `run workflow ${id}${rest.length ? ` ${rest.join(" ")}` : ""}${id === "ship-it" || id === "site-launch" ? " (full plan shown, will ask to confirm)" : ""}`,
      };
    },
  },
  {
    re: /^(?:run|start|execute)\s+(?:the\s+)?(?:ship\s+it|site\s+launch)(?:\s+(.+))?$/i,
    build: (m) => {
      const id = /site/i.test(m[0]) ? "site-launch" : "ship-it";
      const rest = m[1] ? m[1].split(/\s+/).filter(Boolean) : [];
      return {
        command: "run",
        args: [id, ...rest],
        confidence: "exact",
        echo: `run workflow ${id}${rest.length ? ` ${rest.join(" ")}` : ""} (full plan shown, will ask to confirm)`,
      };
    },
  },

  // ── Website parity: GitHub ──
  {
    re: /^(?:star|add a star to)\s+(?:the\s+)?(?!(?:it|this|that|repo)$)([\w.-]+\/[\w.-]+)\s*$/i,
    build: (m) => ({
      command: "star",
      args: [m[1]],
      confidence: "exact",
      echo: `star ${m[1]} (public — will ask to confirm)`,
      requiresConfirm: true,
    }),
  },
  {
    re: /^(?:unstar|remove (?:my )?star from)\s+(?:the\s+)?([\w.-]+\/[\w.-]+)\s*$/i,
    build: (m) => ({ command: "unstar", args: [m[1]], confidence: "exact", echo: `unstar ${m[1]}` }),
  },
  {
    re: /^(?:fork|make a fork of)\s+(?:the\s+)?(?!(?:it|this|that|repo)$)([\w.-]+\/[\w.-]+)\s*$/i,
    build: (m) => ({
      command: "fork",
      args: [m[1]],
      confidence: "exact",
      echo: `fork ${m[1]} into your account (public — will ask to confirm)`,
      requiresConfirm: true,
    }),
  },
  {
    // Search needs a real object: not bare, not "anything/something".
    re: /^(?:search(?:\s+for)?|look up)\s+(?!(?:anything|something|stuff|it|this|for|the|a)$)(.{2,})$/i,
    build: (m) => ({ command: "search", args: m[1].split(/\s+/), confidence: "exact", echo: `search GitHub for "${m[1].slice(0, 30)}"` }),
  },
  {
    re: /^(?:show|list|get)\s+(?:the\s+)?(?:recent\s+)?commits(?:\s+(?:for|on|in)\s+([\w./-]+))?(?:\s+(?:on|from)\s+([\w./-]+))?\s*$/i,
    build: (m) => ({
      command: "commits",
      args: m[1] ? [m[1], ...(m[2] ? [m[2]] : [])] : [],
      confidence: "exact",
      echo: `show commits${m[1] ? ` for ${m[1]}` : ""}`,
    }),
  },
  {
    re: /^(?:view|show|open)\s+(?:pr|pull request)\s*#?(\d+)\s+(?:in|on)\s+([\w./-]+)\s*$/i,
    build: (m) => ({ command: "pr", args: ["view", m[2], m[1]], confidence: "exact", echo: `show PR #${m[1]} in ${m[2]}` }),
  },
  {
    re: /^(?:comment on\s+)(?:pr|pull request)\s*#?(\d+)\s+(?:in|on)\s+([\w./-]+)\s+(.+)$/i,
    build: (m) => ({
      command: "pr",
      args: ["comment", m[2], m[1], m[3]],
      confidence: "exact",
      echo: `post this public comment on PR #${m[1]} in ${m[2]}: "${m[3].slice(0, 80)}" (will ask to confirm)`,
      requiresConfirm: true,
    }),
  },
  {
    re: /^(close|reopen)\s+(?:pr|pull request)\s*#?(\d+)\s+(?:in|on)\s+([\w./-]+)\s*$/i,
    build: (m) => ({
      command: "pr",
      args: [m[1].toLowerCase(), m[3], m[2]],
      confidence: "exact",
      echo: `${m[1].toLowerCase()} PR #${m[2]} in ${m[3]} (will ask to confirm)`,
    }),
  },
  {
    re: /^(?:view|show|open)\s+(?:issue|bug)\s*#?(\d+)\s+(?:in|on)\s+([\w./-]+)\s*$/i,
    build: (m) => ({ command: "issue", args: ["view", m[2], m[1]], confidence: "exact", echo: `show issue #${m[1]} in ${m[2]}` }),
  },
  {
    re: /^(?:comment on\s+)(?:issue|bug)\s*#?(\d+)\s+(?:in|on)\s+([\w./-]+)\s+(.+)$/i,
    build: (m) => ({
      command: "issue",
      args: ["comment", m[2], m[1], m[3]],
      confidence: "exact",
      echo: `post this public comment on issue #${m[1]} in ${m[2]}: "${m[3].slice(0, 80)}" (will ask to confirm)`,
      requiresConfirm: true,
    }),
  },
  {
    re: /^(close|reopen)\s+(?:issue|bug)\s*#?(\d+)\s+(?:in|on)\s+([\w./-]+)\s*$/i,
    build: (m) => ({
      command: "issue",
      args: [m[1].toLowerCase(), m[3], m[2]],
      confidence: "exact",
      echo: `${m[1].toLowerCase()} issue #${m[2]} in ${m[3]} (will ask to confirm)`,
    }),
  },
  {
    re: /^(?:delete|remove)\s+(?:the\s+)?(?:repo|repository)\s+([\w./-]+)\s*$/i,
    build: (m) => ({
      command: "repo-delete",
      args: [m[1]],
      confidence: "exact",
      echo: `delete repository ${m[1]} (will ask to confirm)`,
    }),
  },

  // ── Website parity: Vercel ──
  {
    re: /^(?:promote|push to production|make live)\s+(?:deployment\s+)?(?!(?:it|this|that)$)(\S+)\s*$/i,
    build: (m) => ({
      command: "promote",
      args: [m[1]],
      confidence: "exact",
      echo: `promote ${m[1]} to production (will ask to confirm)`,
    }),
  },
  {
    re: /^(?:cancel|stop|abort)\s+(?:the\s+)?(?:deployment|deploy)\s+(\S+)\s*$/i,
    build: (m) => ({
      command: "deployment-cancel",
      args: [m[1]],
      confidence: "exact",
      echo: `cancel deployment ${m[1]} (will ask to confirm)`,
    }),
  },
  {
    re: /^(?:delete|remove)\s+(?:the\s+)?(?:vercel\s+)?project\s+([\w-]+)\s*$/i,
    build: (m) => ({
      command: "project-delete",
      args: [m[1]],
      confidence: "exact",
      echo: `delete Vercel project ${m[1]} (will ask to confirm)`,
    }),
  },
];

/** Keyword cues for "likely" suggestions when no exact rule matches. */
const CUES: { words: string[]; command: string; hint: string }[] = [
  { words: ["repo", "repository", "repos"], command: "repos", hint: "try \"list my repos\" or /repos" },
  { words: ["deploy", "deployment", "deployments"], command: "deployments", hint: "try \"deploy my-app to vercel\" or /deployments" },
  { words: ["star", "fork"], command: "repos", hint: "try \"star owner/name\" or \"fork owner/name\"" },
  { words: ["search", "find", "look up"], command: "search", hint: "try \"search for <query>\" or /search <query>" },
  { words: ["commit", "commits"], command: "commits", hint: "try \"show commits for owner/name\" or /commits owner/name" },
  { words: ["comment", "review"], command: "pr", hint: "try \"comment on pr 12 in owner/name <text>\"" },
  { words: ["promote", "production"], command: "promote", hint: "try \"promote <deployment-id>\" or /promote <deployment-id>" },
  { words: ["dns", "record", "domain", "cache", "purge", "cdn"], command: "dns", hint: "try \"list dns for example.com\" or /dns (Cloudflare coming soon)" },
  { words: ["zone", "zones", "cloudflare"], command: "zones", hint: "try /zones (Cloudflare coming soon)" },
  { words: ["service", "services", "render", "restart"], command: "services", hint: "try /services (Render coming soon)" },
  { words: ["connect", "login", "auth"], command: "connect", hint: "try /connect" },
  { words: ["status", "health", "online"], command: "status", hint: "try /status or \"run health check\"" },
  { words: ["activity", "happened", "events"], command: "activity", hint: "try /activity or \"activity in the last 24h\"" },
  { words: ["workflow", "workflows", "ship", "pipeline", "run"], command: "workflows", hint: `try /workflows (${WORKFLOW_IDS.join(", ")})` },
  { words: ["project", "projects"], command: "projects", hint: "try \"list my projects\" or /projects" },
];

/** Whole-word/phrase cue match: "starting" must not cue "star". */
function cueMatches(lower: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(lower);
}

export function parse(text: string): NlpResult | null {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t || t.startsWith("/")) return null;

  // Trailing punctuation ("list my repos?") must not break exactness.
  // Try the original first so comment text keeps its punctuation.
  const stripped = t.replace(/[?!.]+$/, "").trim();
  for (const candidate of stripped && stripped !== t ? [t, stripped] : [t]) {
    for (const rule of RULES) {
      const m = candidate.match(rule.re);
      if (m) return rule.build(m);
    }
  }

  // Weak match → suggest only (caller decides not to auto-execute).
  const lower = stripped.toLowerCase();
  for (const cue of CUES) {
    if (cue.words.some((w) => cueMatches(lower, w))) {
      return { command: cue.command, args: [], confidence: "likely", echo: cue.hint };
    }
  }
  return null;
}
