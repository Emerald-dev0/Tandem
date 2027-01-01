/**
 * GitHub commands — real API calls through the vaulted connection.
 *
 * Destructive actions use persisted confirmations (askConfirmAction /
 * askTypeConfirm from shared.ts): the prompt is only shown after the
 * connection check inside withProvider and after resolving the target
 * (PR title, workflow name, current visibility, …), and the confirmed
 * run re-enters withProvider so it works on any serverless instance.
 * Confirmation args are JSON-serializable and carry no secrets.
 */

import { Telegraf, Context, Markup } from "telegraf";
import * as gh from "../providers/github.js";
import {
  withProvider,
  escapeHtml,
  fmtAgo,
  askConfirmAction,
  askTypeConfirm,
  registerConfirmAction,
  parseArgs,
  safeHref,
} from "./shared.js";

/** Quoted-arg parsing: /commit o/r f.txt "fix the thing" "file content…" */
export function argsOf(ctx: Context): string[] {
  const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
  return parseArgs(text).slice(1);
}

const REPOS_PER_PAGE = 20;

// ── Pure parsing / rendering helpers (unit-tested) ──────────────────

export interface CreateRepoArgs {
  name?: string;
  isPrivate: boolean;
  description?: string;
}

/**
 * Only an explicit public/private token in position 2 is consumed as
 * visibility; anything else is the start of the description, so
 * `/create_repo my-app my cool app` keeps its description intact.
 */
export function parseCreateRepoArgs(args: string[]): CreateRepoArgs {
  const [name, second, ...rest] = args;
  if (!name) return { isPrivate: true };
  const vis = (second ?? "").toLowerCase();
  if (vis === "public" || vis === "private") {
    return { name, isPrivate: vis === "private", description: rest.join(" ") || undefined };
  }
  return {
    name,
    isPrivate: true,
    description: [second, ...rest].filter(Boolean).join(" ") || undefined,
  };
}

export type WorkflowArgs =
  | { kind: "list"; full: string }
  | { kind: "run"; full: string; workflow: string; ref?: string }
  | { kind: "usage" };

/**
 * Accept both documented orders:
 *   /workflow owner/name            /workflow list owner/name
 *   /workflow owner/name list       /workflow run owner/name <wf> [ref]
 *   /workflow owner/name run <wf> [ref]
 * Quote workflow names with spaces: /workflow run o/r "CI Build" main
 */
export function parseWorkflowArgs(args: string[]): WorkflowArgs {
  const [a, b, c, d] = args;
  if (!a) return { kind: "usage" };
  if (a === "list" && b) return { kind: "list", full: b };
  if (a === "run" && b && c) return { kind: "run", full: b, workflow: c, ref: d };
  if (b === "list") return { kind: "list", full: a };
  if (b === "run" && c) return { kind: "run", full: a, workflow: c, ref: d };
  if (!b && a.includes("/")) return { kind: "list", full: a };
  return { kind: "usage" };
}

/** GitHub's mergeable:null means "still computing", never "yes". */
export function mergeableLabel(mergeable: boolean | null | undefined): string {
  if (mergeable === true) return "yes";
  if (mergeable === false) return "no (conflicts)";
  return "unknown (GitHub is still computing it)";
}

export function checksLabel(checks: gh.CheckSummary | null | undefined): string {
  if (!checks) return "unknown";
  if (!checks.total) return "none reported";
  return `${checks.passed} passed, ${checks.failed} failed, ${checks.pending} pending (of ${checks.total})`;
}

/** "showing X of Y" when the total is known, honest floor otherwise. */
function showingNote(shown: number, total: number | null, fetched: number): string {
  if (total !== null) return shown < total ? `\n\n<i>Showing ${shown} of ${total}.</i>` : "";
  return `\n\n<i>Showing ${shown} of ${fetched}+.</i>`;
}

function firstNote(shown: number, cap: number): string {
  return shown >= cap ? `\n\n<i>Showing the first ${cap}.</i>` : "";
}

const str = (args: Record<string, unknown>, key: string): string => String(args[key] ?? "");
const num = (args: Record<string, unknown>, key: string): number => Number(args[key] ?? 0);

// ── Repos ───────────────────────────────────────────────────────────

export async function cmdRepos(ctx: Context, args: string[]) {
  const page = Math.max(1, Number(args[0]) || 1);
  await withProvider(ctx, "github", "repos.list", async (conn) => {
    const { repos, hasNextPage } = await gh.listRepos(conn, page, REPOS_PER_PAGE);
    const navRow = [
      ...(page > 1 ? [Markup.button.callback("⬅️ Prev", `repos:page:${page - 1}`)] : []),
      ...(hasNextPage ? [Markup.button.callback("➡️ Next", `repos:page:${page + 1}`)] : []),
    ];
    const extra = navRow.length
      ? { reply_markup: Markup.inlineKeyboard([navRow]).reply_markup }
      : undefined;
    if (!repos.length) {
      return {
        text:
          page === 1
            ? '📂 <b>No repositories found.</b>\n\nCreate one — say <i>"create a private repo called my-app"</i> or use /create_repo my-app.'
            : `📂 Nothing on page ${page} — that was the end of the list.`,
        extra: page > 1 ? extra : undefined,
      };
    }
    const lines = repos.map(
      (r, i) =>
        `${String((page - 1) * REPOS_PER_PAGE + i + 1).padStart(2, " ")}. ` +
        `${r.private ? "🔒" : "🌐"} <a href="${safeHref(r.url)}">${escapeHtml(r.fullName)}</a>` +
        `${r.description ? ` — ${escapeHtml(r.description.slice(0, 40))}` : ""} <i>${fmtAgo(r.updatedAt)}</i>`
    );
    return {
      text:
        `📂 <b>Your repositories</b> — page ${page}\n\n` +
        lines.join("\n") +
        `\n\n/repo owner/name for details.${hasNextPage ? "" : " <i>That's everything.</i>"}`,
      extra,
    };
  });
}

async function createRepoAndReport(ctx: Context, parsed: Required<Pick<CreateRepoArgs, "name">> & CreateRepoArgs) {
  await withProvider(ctx, "github", "repos.create", async (conn) => {
    const repo = await gh.createRepo(conn, parsed.name, {
      isPrivate: parsed.isPrivate,
      description: parsed.description,
      autoInit: true,
    });
    return (
      `✅ <b>Repository created</b>\n\n` +
      `📂 <a href="${safeHref(repo.url)}">${escapeHtml(repo.fullName)}</a> (${repo.private ? "private" : "public"})\n\n` +
      `Next: /create-project ${escapeHtml(parsed.name)} ${escapeHtml(repo.fullName)} then /deploy ${escapeHtml(parsed.name)}`
    );
  });
}

export async function cmdCreateRepo(ctx: Context, args: string[]) {
  const parsed = parseCreateRepoArgs(args);
  if (!parsed.name) {
    return ctx.reply(
      'Usage: /create_repo <name> [private|public] [description…]\n' +
        'Visibility defaults to private; quote a description with spaces if you like.\n' +
        'Or say "create a private repo called my-app".'
    );
  }
  const name = parsed.name;
  if (parsed.isPrivate) return createRepoAndReport(ctx, { ...parsed, name });
  // Public: connection check first (inside withProvider), then confirm.
  await withProvider(
    ctx,
    "github",
    "repos.create",
    async () => {
      await askConfirmAction(ctx, {
        kind: "gh.create_repo",
        args: { name, isPrivate: false, description: parsed.description ?? null },
        question:
          `Create <b>PUBLIC</b> repo <b>${escapeHtml(name)}</b>? Anyone on the internet can see it.` +
          (parsed.description ? `\nDescription: ${escapeHtml(parsed.description)}` : ""),
        yesLabel: "🌐 Yes, make it public",
      });
    },
    { logActivity: false }
  );
}

export async function cmdRepo(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /repo owner/name");
  await withProvider(ctx, "github", "repos.get", async (conn) => {
    const r = await gh.getRepo(conn, full);
    const f = escapeHtml(r.fullName);
    return (
      `📂 <b><a href="${safeHref(r.url)}">${f}</a></b>\n\n` +
      `${r.description ? `${escapeHtml(r.description)}\n\n` : ""}` +
      `${r.private ? "🔒 private" : "🌐 public"} · ${escapeHtml(r.language ?? "—")} · ⭐ ${r.stars} · 🐞 ${r.openIssues} open issues\n` +
      `Default branch: <code>${escapeHtml(r.defaultBranch)}</code>\n\n` +
      `/branches ${f} · /prs ${f} · /issues ${f} · /runs ${f}`
    );
  });
}

export async function cmdFile(ctx: Context, args: string[]) {
  const [full, path, ref] = args;
  if (!full || !path) return ctx.reply("Usage: /file owner/name <path> [branch]");
  await withProvider(ctx, "github", "files.get", async (conn) => {
    const f = await gh.getFile(conn, full, path, ref);
    if (f.binary) {
      return `📄 <b>${escapeHtml(f.path)}</b> (${f.size} bytes)\n\nBinary file — Tandem can't show its contents here.`;
    }
    const shown = f.text.slice(0, 2800);
    const truncated = f.truncated || f.text.length > shown.length;
    return (
      `📄 <b>${escapeHtml(f.path)}</b> (${f.size} bytes)\n\n` +
      `<pre>${escapeHtml(shown)}</pre>\n\n` +
      (truncated ? `<i>Truncated — showing the first ${shown.length} characters.</i>\n` : "") +
      `sha: <code>${escapeHtml(String(f.sha).slice(0, 8))}</code> — use /commit to change it.`
    );
  });
}

export async function cmdCommit(ctx: Context, args: string[]) {
  const [full, path, message, ...contentParts] = args;
  const content = contentParts.join(" ");
  if (!full || !path || !message || !content) {
    return ctx.reply(
      "Usage: /commit owner/name <path> \"<message>\" \"<content>\"\n" +
        'Quote the message and content so spaces survive, e.g.\n' +
        '/commit octo/app README.md "update the readme" "# Hello world"\n' +
        "Existing files are updated; new paths are created."
    );
  }
  await withProvider(
    ctx,
    "github",
    "files.commit",
    async (conn) => {
      // Resolve create-vs-overwrite before asking, so the prompt is honest.
      let exists = true;
      try {
        await gh.getFile(conn, full, path);
      } catch (err) {
        if ((err as { status?: number })?.status === 404) exists = false;
        else throw err;
      }
      await askConfirmAction(ctx, {
        kind: "gh.commit",
        args: { full, path, message, content },
        question:
          `${exists ? "Overwrite" : "Create"} <code>${escapeHtml(path)}</code> in <b>${escapeHtml(full)}</b>?\n` +
          `Message: ${escapeHtml(message.slice(0, 200))}\n` +
          `Content: ${content.length} character(s).`,
        yesLabel: "✅ Yes, commit",
      });
    },
    { logActivity: false }
  );
}

export async function cmdBranches(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /branches owner/name");
  await withProvider(ctx, "github", "branches.list", async (conn) => {
    const { branches, total, fetched } = await gh.listBranches(conn, full);
    if (!branches.length) return `🌿 <b>Branches</b> — ${escapeHtml(full)}\n\nNone found.`;
    return (
      `🌿 <b>Branches</b> — ${escapeHtml(full)}\n\n${branches
        .map((b) => `• <code>${escapeHtml(b.name)}</code>${b.protected ? " 🔒" : ""}`)
        .join("\n")}` + showingNote(branches.length, total, fetched)
    );
  });
}

export async function cmdBranch(ctx: Context, args: string[]) {
  const [full, name, from] = args;
  if (!full || !name) return ctx.reply("Usage: /branch owner/name <new-branch> [from-branch]");
  await withProvider(ctx, "github", "branches.create", async (conn) => {
    const b = await gh.createBranch(conn, full, name, from);
    return `🌿 Created <code>${escapeHtml(b.name)}</code> from <code>${escapeHtml(b.from)}</code>`;
  });
}

// ── Pull requests ───────────────────────────────────────────────────

export async function cmdPrs(ctx: Context, args: string[]) {
  const [full, state] = args;
  if (!full) return ctx.reply("Usage: /prs owner/name [open|closed|all]");
  await withProvider(ctx, "github", "prs.list", async (conn) => {
    const prs = await gh.listPRs(conn, full, (state as "open" | "closed" | "all") ?? "open");
    if (!prs.length) return "🈳 No pull requests.";
    return (
      `🔀 <b>Pull requests</b> — ${escapeHtml(full)}\n\n${prs
        .map(
          (p) =>
            `${p.draft ? "📝" : "🔀"} #${p.number} <a href="${safeHref(p.url)}">${escapeHtml(p.title)}</a> <code>${escapeHtml(p.head)}→${escapeHtml(p.base)}</code> [${escapeHtml(p.state)}]`
        )
        .join("\n")}` + firstNote(prs.length, 10)
    );
  });
}

export async function cmdPr(ctx: Context, args: string[]) {
  const [sub, full, a, ...rest] = args;
  if (sub === "create" && full && a && rest.length) {
    return withProvider(ctx, "github", "prs.create", async (conn) => {
      const p = await gh.createPR(conn, full, rest.slice(1).join(" ") || `Merge ${a} into ${rest[0]}`, a, rest[0]);
      return `✅ PR #${p.number} opened: <a href="${safeHref(p.url)}">${escapeHtml(p.title)}</a>`;
    });
  }
  if (sub === "view" && full && a) {
    return withProvider(ctx, "github", "prs.get", async (conn) => {
      const p = await gh.getPR(conn, full, Number(a));
      return (
        `🔀 <b>PR #${p.number}</b> [${escapeHtml(p.state)}${p.merged ? " · merged" : ""}${p.draft ? " · draft" : ""}]\n` +
        `<a href="${safeHref(p.url)}">${escapeHtml(p.title)}</a>\n\n` +
        `${p.body ? `${escapeHtml(p.body)}\n\n` : ""}` +
        `<code>${escapeHtml(p.head)} → ${escapeHtml(p.base)}</code> · ${p.changedFiles} file(s) · by @${escapeHtml(p.author)}\n` +
        `Mergeable: ${mergeableLabel(p.mergeable)}${p.mergeableState ? ` (${escapeHtml(p.mergeableState)})` : ""}\n` +
        `Checks: ${checksLabel(p.checks)}\n\n` +
        `/pr comment ${escapeHtml(full)} ${p.number} <text> · /pr merge ${escapeHtml(full)} ${p.number}`
      );
    });
  }
  if (sub === "comment" && full && a && rest.length) {
    return withProvider(ctx, "github", "prs.comment", async (conn) => {
      const c = await gh.commentPR(conn, full, Number(a), rest.join(" "));
      return `💬 Commented on PR #${escapeHtml(a)}${c.url ? ` — <a href="${safeHref(c.url)}">view</a>` : ""}`;
    });
  }
  if ((sub === "close" || sub === "reopen") && full && a) {
    if (sub === "reopen") {
      return withProvider(ctx, "github", "prs.reopen", async (conn) => {
        await gh.setPRState(conn, full, Number(a), "open");
        return `✅ PR #${escapeHtml(a)} reopened.`;
      });
    }
    return withProvider(
      ctx,
      "github",
      "prs.close",
      async (conn) => {
        const p = await gh.getPR(conn, full, Number(a));
        if (p.state !== "open") {
          await ctx.reply(`PR #${p.number} in <b>${escapeHtml(full)}</b> is already ${escapeHtml(p.state)}.`, { parse_mode: "HTML" });
          return;
        }
        await askConfirmAction(ctx, {
          kind: "gh.pr_close",
          args: { full, number: p.number },
          question: `Close PR #${p.number} "<b>${escapeHtml(p.title)}</b>" in <b>${escapeHtml(full)}</b> without merging?`,
          yesLabel: "✅ Yes, close it",
        });
      },
      { logActivity: false }
    );
  }
  if (sub === "merge" && full && a) {
    return withProvider(
      ctx,
      "github",
      "prs.merge",
      async (conn) => {
        const p = await gh.getPR(conn, full, Number(a));
        if (p.merged || p.state !== "open") {
          await ctx.reply(
            `PR #${p.number} in <b>${escapeHtml(full)}</b> is already ${p.merged ? "merged" : escapeHtml(p.state)} — nothing to merge.`,
            { parse_mode: "HTML" }
          );
          return;
        }
        await askConfirmAction(ctx, {
          kind: "gh.pr_merge",
          args: { full, number: p.number },
          question:
            `Merge PR #${p.number} "<b>${escapeHtml(p.title)}</b>" in <b>${escapeHtml(full)}</b> (squash)?\n` +
            `<code>${escapeHtml(p.head)} → ${escapeHtml(p.base)}</code>${p.draft ? " · 📝 draft" : ""}\n` +
            `Mergeable: ${mergeableLabel(p.mergeable)}${p.mergeableState ? ` (${escapeHtml(p.mergeableState)})` : ""}\n` +
            `Checks: ${checksLabel(p.checks)}`,
          yesLabel: `🔀 Yes, merge #${p.number}`,
        });
      },
      { logActivity: false }
    );
  }
  return ctx.reply(
    "Usage:\n" +
      "/pr view owner/name <n>\n/pr create owner/name <head> <base> [title]\n" +
      "/pr comment owner/name <n> <text>\n/pr merge owner/name <n>\n/pr close|reopen owner/name <n>"
  );
}

// ── Issues ──────────────────────────────────────────────────────────

export async function cmdIssues(ctx: Context, args: string[]) {
  const [full, state] = args;
  if (!full) return ctx.reply("Usage: /issues owner/name [open|closed|all]");
  await withProvider(ctx, "github", "issues.list", async (conn) => {
    const { issues, total } = await gh.listIssues(conn, full, (state as "open" | "closed" | "all") ?? "open");
    if (!issues.length) return "🈳 No issues.";
    const note =
      total !== null
        ? issues.length < total
          ? `\n\n<i>Showing ${issues.length} of ${total} issues.</i>`
          : ""
        : `\n\n<i>Showing the first ${issues.length} issues; more exist.</i>`;
    return (
      `🐞 <b>Issues</b> — ${escapeHtml(full)}\n\n${issues
        .map((i) => `${i.state === "open" ? "🟢" : "🟣"} #${i.number} <a href="${safeHref(i.url)}">${escapeHtml(i.title)}</a>${i.labels.length ? ` [${i.labels.map(escapeHtml).join(", ")}]` : ""}`)
        .join("\n")}` + note
    );
  });
}

export async function cmdIssue(ctx: Context, args: string[]) {
  const [sub, full, a, ...rest] = args;
  if (sub === "open" && full && a) {
    return withProvider(ctx, "github", "issues.create", async (conn) => {
      const i = await gh.createIssue(conn, full, [a, ...rest].join(" "), undefined);
      return `✅ Issue #${i.number}: <a href="${safeHref(i.url)}">${escapeHtml(i.title)}</a>`;
    });
  }
  if (sub === "view" && full && a) {
    return withProvider(ctx, "github", "issues.get", async (conn) => {
      const i = await gh.getIssue(conn, full, Number(a));
      return (
        `🐞 <b>Issue #${i.number}</b> [${escapeHtml(i.state)}]\n` +
        `<a href="${safeHref(i.url)}">${escapeHtml(i.title)}</a>\n\n` +
        `${i.body ? `${escapeHtml(i.body)}\n\n` : ""}` +
        `${i.labels.length ? `Labels: ${i.labels.map(escapeHtml).join(", ")}\n` : ""}` +
        `${i.assignees.length ? `Assignees: ${i.assignees.map((u) => `@${escapeHtml(u)}`).join(", ")}\n` : ""}` +
        `by @${escapeHtml(i.author)}\n\n` +
        `/issue comment ${escapeHtml(full)} ${i.number} <text> · /issue close ${escapeHtml(full)} ${i.number}`
      );
    });
  }
  if (sub === "comment" && full && a && rest.length) {
    return withProvider(ctx, "github", "issues.comment", async (conn) => {
      const c = await gh.commentIssue(conn, full, Number(a), rest.join(" "));
      return `💬 Commented on issue #${escapeHtml(a)}${c.url ? ` — <a href="${safeHref(c.url)}">view</a>` : ""}`;
    });
  }
  if (sub === "label" && full && a && rest.length) {
    return withProvider(ctx, "github", "issues.label", async (conn) => {
      await gh.labelIssue(conn, full, Number(a), rest);
      return `🏷 Labeled issue #${escapeHtml(a)}: ${rest.map(escapeHtml).join(", ")}`;
    });
  }
  if ((sub === "close" || sub === "reopen") && full && a) {
    if (sub === "reopen") {
      return withProvider(ctx, "github", "issues.reopen", async (conn) => {
        await gh.setIssueState(conn, full, Number(a), "open");
        return `✅ Issue #${escapeHtml(a)} reopened.`;
      });
    }
    return withProvider(
      ctx,
      "github",
      "issues.close",
      async (conn) => {
        const i = await gh.getIssue(conn, full, Number(a));
        if (i.state !== "open") {
          await ctx.reply(`Issue #${i.number} in <b>${escapeHtml(full)}</b> is already ${escapeHtml(i.state)}.`, { parse_mode: "HTML" });
          return;
        }
        await askConfirmAction(ctx, {
          kind: "gh.issue_close",
          args: { full, number: i.number },
          question: `Close issue #${i.number} "<b>${escapeHtml(i.title)}</b>" in <b>${escapeHtml(full)}</b>?`,
          yesLabel: "✅ Yes, close it",
        });
      },
      { logActivity: false }
    );
  }
  return ctx.reply(
    "Usage:\n" +
      "/issue view owner/name <n>\n/issue open owner/name <title…>\n" +
      "/issue comment owner/name <n> <text>\n/issue label owner/name <n> <label…>\n" +
      "/issue close|reopen owner/name <n>"
  );
}

// ── Releases / Actions ──────────────────────────────────────────────

export async function cmdReleases(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /releases owner/name");
  await withProvider(ctx, "github", "releases.list", async (conn) => {
    const rs = await gh.listReleases(conn, full);
    if (!rs.length) return "🈳 No releases.";
    return (
      `🏷 <b>Releases</b> — ${escapeHtml(full)}\n\n${rs
        .map((r) => `🏷 <a href="${safeHref(r.url)}">${escapeHtml(r.tag)}</a> ${escapeHtml(r.name ?? "")} <i>${fmtAgo(r.publishedAt)}</i>`)
        .join("\n")}` + firstNote(rs.length, 10)
    );
  });
}

export async function cmdRelease(ctx: Context, args: string[]) {
  const [full, tag, ...rest] = args;
  if (!full || !tag) return ctx.reply("Usage: /release owner/name <tag> [notes…]");
  const notes = rest.join(" ") || null;
  await withProvider(
    ctx,
    "github",
    "releases.create",
    async (conn) => {
      const repo = await gh.getRepo(conn, full);
      await askConfirmAction(ctx, {
        kind: "gh.release",
        args: { full: repo.fullName, tag, notes },
        question:
          `Publish release <b>${escapeHtml(tag)}</b> on <b>${escapeHtml(repo.fullName)}</b> ` +
          `(default branch <code>${escapeHtml(repo.defaultBranch)}</code>)?` +
          (notes ? `\nNotes: ${escapeHtml(notes.slice(0, 200))}` : "\nRelease notes will be auto-generated."),
        yesLabel: "🏷 Yes, publish",
      });
    },
    { logActivity: false }
  );
}

export async function cmdRuns(ctx: Context, args: string[]) {
  const [sub, full, id] = args;
  if ((sub === "cancel" || sub === "rerun") && full && id) {
    const kind = sub === "cancel" ? "gh.run_cancel" : "gh.run_rerun";
    return withProvider(
      ctx,
      "github",
      `runs.${sub}`,
      async (conn) => {
        const run = await gh.getRun(conn, full, Number(id));
        if (sub === "cancel" && run.status === "completed") {
          await ctx.reply(
            `Run ${run.id} ("${escapeHtml(run.name)}") in <b>${escapeHtml(full)}</b> already completed (${escapeHtml(run.conclusion ?? "done")}) — nothing to cancel.`,
            { parse_mode: "HTML" }
          );
          return;
        }
        await askConfirmAction(ctx, {
          kind,
          args: { full, runId: run.id },
          question:
            sub === "cancel"
              ? `Cancel workflow run ${run.id} "<b>${escapeHtml(run.name)}</b>" (${escapeHtml(run.status)}) in <b>${escapeHtml(full)}</b>?`
              : `Re-run workflow run ${run.id} "<b>${escapeHtml(run.name)}</b>" in <b>${escapeHtml(full)}</b>? It may repeat deployments or other side effects.`,
          yesLabel: sub === "cancel" ? "🚫 Yes, cancel it" : "🔁 Yes, re-run",
        });
      },
      { logActivity: false }
    );
  }
  const repo = sub && !id ? sub : full;
  if (!repo) return ctx.reply("Usage:\n/runs owner/name\n/runs cancel owner/name <run-id>\n/runs rerun owner/name <run-id>");
  await withProvider(ctx, "github", "runs.list", async (conn) => {
    const runs = await gh.listRuns(conn, repo);
    if (!runs.length) return "🈳 No workflow runs.";
    const icon = (c?: string | null) => (c === "success" ? "✅" : c === "failure" ? "❌" : c === "cancelled" ? "🚫" : "🔄");
    return (
      `⚙️ <b>Workflow runs</b> — ${escapeHtml(repo)}\n\n${runs
        .map((r: { conclusion?: string | null; status?: string; url: string; name: string; branch?: string | null; createdAt: string; id?: number }) => `${icon(r.conclusion ?? r.status)} <a href="${safeHref(r.url)}">${escapeHtml(r.name)}</a> — ${escapeHtml(r.branch ?? "")} <i>${fmtAgo(r.createdAt)}</i> <code>${r.id ?? ""}</code>`)
        .join("\n")}` + firstNote(runs.length, 8)
    );
  });
}

export async function cmdWorkflow(ctx: Context, args: string[]) {
  const parsed = parseWorkflowArgs(args);
  if (parsed.kind === "usage") {
    return ctx.reply(
      "Usage:\n/workflow owner/name — list workflows\n" +
        "/workflow run owner/name <workflow-name-or-file> [ref]\n" +
        'Quote names with spaces: /workflow run owner/name "CI Build" main'
    );
  }
  if (parsed.kind === "run") {
    const { full, workflow } = parsed;
    return withProvider(
      ctx,
      "github",
      "runs.trigger",
      async (conn) => {
        // Resolve name → dispatchable id/filename before confirming, and
        // default the ref to the repo's default branch (not assumed main).
        const resolved = await gh.resolveWorkflow(conn, full, workflow);
        const ref = parsed.ref ?? (await gh.getRepo(conn, full)).defaultBranch;
        await askConfirmAction(ctx, {
          kind: "gh.workflow_run",
          args: { full, dispatchRef: resolved.dispatchRef, label: resolved.label, ref },
          question: `Trigger workflow <b>${escapeHtml(resolved.label)}</b> in <b>${escapeHtml(full)}</b> on <code>${escapeHtml(ref)}</code>?`,
          yesLabel: "🚀 Yes, trigger it",
        });
      },
      { logActivity: false }
    );
  }
  const { full } = parsed;
  return withProvider(ctx, "github", "runs.workflows", async (conn) => {
    const wfs = await gh.listWorkflows(conn, full);
    if (!wfs.length) return "🈳 No workflows in this repo.";
    return `⚙️ <b>Workflows</b> — ${escapeHtml(full)}\n\n${wfs
      .map((w) => `${w.state === "active" ? "🟢" : "⏸"} ${escapeHtml(w.name)} <code>${escapeHtml(w.path)}</code>`)
      .join("\n")}\n\n/workflow run ${escapeHtml(full)} <name-or-file>`;
  });
}

export async function cmdCollaborators(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /collaborators owner/name");
  await withProvider(ctx, "github", "collaborators.list", async (conn) => {
    const { collaborators, total, fetched } = await gh.listCollaborators(conn, full);
    if (!collaborators.length) return `👥 <b>Collaborators</b> — ${escapeHtml(full)}\n\nNone found.`;
    return (
      `👥 <b>Collaborators</b> — ${escapeHtml(full)}\n\n${collaborators
        .map((u) => `• @${escapeHtml(u.login)} (${escapeHtml(u.role)})`)
        .join("\n")}` + showingNote(collaborators.length, total, fetched)
    );
  });
}

// ── Search / star / fork / commits ──────────────────────────────────

export async function cmdSearch(ctx: Context, args: string[]) {
  const q = args.join(" ").trim();
  if (!q) return ctx.reply('Usage: /search <query>\nExample: /search react dashboard\nOr say "search for login bug".');
  await withProvider(ctx, "github", "search", async (conn) => {
    const [repos, issues] = await Promise.all([
      gh.searchRepos(conn, q, 5),
      gh.searchIssues(conn, q, 5),
    ]);
    const repoLines = repos.map(
      (r) =>
        `⭐ ${r.stars} <a href="${safeHref(r.url)}">${escapeHtml(r.fullName)}</a>${r.description ? ` — ${escapeHtml(r.description.slice(0, 40))}` : ""}`
    );
    const issueLines = issues.map(
      (i) =>
        `${i.isPR ? "🔀" : "🐞"} <a href="${safeHref(i.url)}">${escapeHtml(i.repo)}#${i.number}</a> ${escapeHtml(i.title.slice(0, 45))} [${escapeHtml(i.state)}]`
    );
    if (!repoLines.length && !issueLines.length) return `🔍 Nothing found for "${escapeHtml(q)}".`;
    const capped = repos.length >= 5 || issues.length >= 5;
    return (
      `🔍 <b>Results for "${escapeHtml(q)}"</b>\n\n${repoLines.length ? `Repositories:\n${repoLines.join("\n")}\n` : ""}${issueLines.length ? `\nIssues & PRs:\n${issueLines.join("\n")}` : ""}` +
      (capped ? "\n\n<i>Showing the first 5 of each; refine the query for more.</i>" : "")
    );
  });
}

export async function cmdStar(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /star owner/name");
  await withProvider(ctx, "github", "repos.star", async (conn) => {
    await gh.starRepo(conn, full);
    return `⭐ Starred <b>${escapeHtml(full)}</b>.`;
  });
}

export async function cmdUnstar(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /unstar owner/name");
  await withProvider(ctx, "github", "repos.unstar", async (conn) => {
    await gh.unstarRepo(conn, full);
    return `💫 Unstarred <b>${escapeHtml(full)}</b>.`;
  });
}

export async function cmdFork(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /fork owner/name");
  await withProvider(ctx, "github", "repos.fork", async (conn) => {
    const f = await gh.forkRepo(conn, full);
    return `🍴 Forked → <b>${escapeHtml(f.fullName ?? full)}</b>${f.url ? ` — <a href="${safeHref(f.url)}">view</a>` : ""}`;
  });
}

export async function cmdCommits(ctx: Context, args: string[]) {
  const [full, ref] = args;
  if (!full) return ctx.reply("Usage: /commits owner/name [branch]");
  await withProvider(ctx, "github", "commits.list", async (conn) => {
    const commits = await gh.listCommits(conn, full, ref);
    if (!commits.length) return "🈳 No commits found.";
    return (
      `🧾 <b>Recent commits</b> — ${escapeHtml(full)}${ref ? ` (${escapeHtml(ref)})` : ""}\n\n` +
      commits
        .map(
          (c) =>
            `<code>${escapeHtml(c.sha)}</code> <a href="${safeHref(c.url)}">${escapeHtml(c.message.slice(0, 55))}</a>\n   ${escapeHtml(c.author)} <i>${fmtAgo(c.date)}</i>`
        )
        .join("\n") +
      firstNote(commits.length, 10) +
      `\n\n/commit-info ${escapeHtml(full)} <sha> for the diff summary.`
    );
  });
}

export async function cmdCommitInfo(ctx: Context, args: string[]) {
  const [full, sha] = args;
  if (!full || !sha) return ctx.reply("Usage: /commit-info owner/name <sha>");
  await withProvider(ctx, "github", "commits.get", async (conn) => {
    const c = await gh.getCommit(conn, full, sha);
    return (
      `🧾 <b>Commit ${escapeHtml(c.sha)}</b>\n` +
      `<a href="${safeHref(c.url)}">${escapeHtml(c.message.split("\n")[0].slice(0, 70))}</a>\n` +
      `${escapeHtml(c.author)} <i>${fmtAgo(c.date)}</i> · +${c.stats.additions} −${c.stats.deletions}\n\n` +
      c.files
        .map(
          (f) =>
            `<code>${escapeHtml(f.status[0] ?? "M")}</code> ${escapeHtml(f.name)} <i>+${f.additions} −${f.deletions}</i>`
        )
        .join("\n") +
      (c.filesTotal > c.files.length
        ? `\n\n<i>Showing ${c.files.length} of ${c.filesTotal} changed files.</i>`
        : "")
    );
  });
}

// ── Repo edit / delete ──────────────────────────────────────────────

export async function cmdRepoEdit(ctx: Context, args: string[]) {
  const [full, what, ...rest] = args;
  if (!full || !what) {
    return ctx.reply(
      "Usage:\n/repo-edit owner/name desc <new description>\n/repo-edit owner/name public|private"
    );
  }
  if (what === "desc") {
    const description = rest.join(" ");
    if (description) {
      return withProvider(ctx, "github", "repos.edit", async (conn) => {
        const r = await gh.updateRepo(conn, full, { description });
        return `✅ Description updated for <b>${escapeHtml(r.fullName ?? full)}</b>.`;
      });
    }
    // Empty desc clears it — that deserves a confirmation, not silence.
    return withProvider(
      ctx,
      "github",
      "repos.edit",
      async (conn) => {
        const repo = await gh.getRepo(conn, full);
        await askConfirmAction(ctx, {
          kind: "gh.repo_desc_clear",
          args: { full: repo.fullName },
          question:
            `Clear the description of <b>${escapeHtml(repo.fullName)}</b>?` +
            (repo.description ? `\nCurrent: ${escapeHtml(repo.description)}` : "\nIt has no description right now."),
          yesLabel: "🧹 Yes, clear it",
        });
      },
      { logActivity: false }
    );
  }
  if (what === "public" || what === "private") {
    return withProvider(
      ctx,
      "github",
      "repos.edit",
      async (conn) => {
        const repo = await gh.getRepo(conn, full);
        const currently = repo.private ? "private" : "public";
        if (currently === what) {
          await ctx.reply(`<b>${escapeHtml(repo.fullName)}</b> is already ${what}.`, { parse_mode: "HTML" });
          return;
        }
        await askConfirmAction(ctx, {
          kind: "gh.repo_visibility",
          args: { full: repo.fullName, visibility: what },
          question:
            `Make <b>${escapeHtml(repo.fullName)}</b> ${what === "public" ? "PUBLIC — anyone on the internet can see it" : "private"}? ` +
            `It is currently ${currently}.`,
          yesLabel: `⚠️ Yes, make it ${what}`,
        });
      },
      { logActivity: false }
    );
  }
  return ctx.reply("Usage:\n/repo-edit owner/name desc <new description>\n/repo-edit owner/name public|private");
}

export async function cmdRepoDelete(ctx: Context, args: string[]) {
  const [full] = args;
  if (!full) return ctx.reply("Usage: /repo-delete owner/name");
  await withProvider(
    ctx,
    "github",
    "repos.delete",
    async (conn) => {
      // Resolve the canonical owner/name first; the user must type it back.
      const repo = await gh.getRepo(conn, full);
      await askTypeConfirm(ctx, {
        kind: "gh.repo_delete",
        args: { full: repo.fullName },
        expected: repo.fullName,
        prompt:
          `🚨 PERMANENTLY delete <b>${escapeHtml(repo.fullName)}</b> (${repo.private ? "private" : "public"}, ⭐ ${repo.stars})?\n` +
          `This cannot be undone. Note: OAuth connections without the delete_repo scope, and some App installs, can't delete repos — GitHub will refuse if so.`,
      });
    },
    { logActivity: false }
  );
}

// ── Persisted confirmation handlers ─────────────────────────────────

export function registerGithubConfirmActions() {
  registerConfirmAction("gh.create_repo", async (ctx, args) => {
    await createRepoAndReport(ctx, {
      name: str(args, "name"),
      isPrivate: args.isPrivate !== false,
      description: typeof args.description === "string" ? args.description : undefined,
    });
  });

  registerConfirmAction("gh.commit", async (ctx, args) => {
    const full = str(args, "full");
    const path = str(args, "path");
    await withProvider(ctx, "github", "files.commit", async (conn) => {
      const r = await gh.commitFile(conn, full, path, str(args, "content"), str(args, "message"));
      return (
        `✅ ${r.created ? "Created" : "Updated"} <code>${escapeHtml(path)}</code> in <b>${escapeHtml(full)}</b>\n` +
        (r.htmlUrl
          ? `<a href="${safeHref(r.htmlUrl)}">view commit</a>`
          : `sha <code>${escapeHtml((r.commitSha ?? "").slice(0, 8))}</code>`)
      );
    });
  });

  registerConfirmAction("gh.pr_close", async (ctx, args) => {
    const full = str(args, "full");
    const number = num(args, "number");
    await withProvider(ctx, "github", "prs.close", async (conn) => {
      await gh.setPRState(conn, full, number, "closed");
      return `✅ PR #${number} in <b>${escapeHtml(full)}</b> closed.`;
    });
  });

  registerConfirmAction("gh.pr_merge", async (ctx, args) => {
    const full = str(args, "full");
    const number = num(args, "number");
    await withProvider(ctx, "github", "prs.merge", async (conn) => {
      const r = await gh.mergePR(conn, full, number, "squash");
      return r.merged
        ? `✅ PR #${number} in <b>${escapeHtml(full)}</b> merged (${escapeHtml((r.sha ?? "").slice(0, 8))})`
        : `Couldn't merge PR #${number}: ${escapeHtml(r.message ?? "GitHub refused")}`;
    });
  });

  registerConfirmAction("gh.issue_close", async (ctx, args) => {
    const full = str(args, "full");
    const number = num(args, "number");
    await withProvider(ctx, "github", "issues.close", async (conn) => {
      await gh.setIssueState(conn, full, number, "closed");
      return `✅ Issue #${number} in <b>${escapeHtml(full)}</b> closed.`;
    });
  });

  registerConfirmAction("gh.release", async (ctx, args) => {
    const full = str(args, "full");
    const tag = str(args, "tag");
    await withProvider(ctx, "github", "releases.create", async (conn) => {
      const r = await gh.createRelease(
        conn,
        full,
        tag,
        tag,
        typeof args.notes === "string" && args.notes ? args.notes : undefined
      );
      return `✅ Release ${escapeHtml(r.tag)} on <b>${escapeHtml(full)}</b>: <a href="${safeHref(r.url)}">view</a>`;
    });
  });

  registerConfirmAction("gh.run_cancel", async (ctx, args) => {
    const full = str(args, "full");
    const runId = num(args, "runId");
    await withProvider(ctx, "github", "runs.cancel", async (conn) => {
      await gh.cancelRun(conn, full, runId);
      return `🚫 Run ${runId} in <b>${escapeHtml(full)}</b> is being cancelled.`;
    });
  });

  registerConfirmAction("gh.run_rerun", async (ctx, args) => {
    const full = str(args, "full");
    const runId = num(args, "runId");
    await withProvider(ctx, "github", "runs.rerun", async (conn) => {
      await gh.rerunRun(conn, full, runId);
      return `🔁 Run ${runId} re-queued. Check /runs ${escapeHtml(full)} shortly.`;
    });
  });

  registerConfirmAction("gh.workflow_run", async (ctx, args) => {
    const full = str(args, "full");
    const ref = str(args, "ref");
    await withProvider(ctx, "github", "runs.trigger", async (conn) => {
      const r = await gh.triggerWorkflow(conn, full, str(args, "dispatchRef"), ref);
      return `🚀 Workflow <b>${escapeHtml(str(args, "label") || r.workflow)}</b> dispatched on <code>${escapeHtml(r.ref)}</code>.\nCheck /runs ${escapeHtml(full)} in a moment.`;
    });
  });

  registerConfirmAction("gh.repo_visibility", async (ctx, args) => {
    const full = str(args, "full");
    const visibility = str(args, "visibility") === "public" ? "public" : "private";
    await withProvider(ctx, "github", "repos.edit", async (conn) => {
      await gh.updateRepo(conn, full, { private: visibility === "private" });
      return `✅ <b>${escapeHtml(full)}</b> is now ${visibility}.`;
    });
  });

  registerConfirmAction("gh.repo_desc_clear", async (ctx, args) => {
    const full = str(args, "full");
    await withProvider(ctx, "github", "repos.edit", async (conn) => {
      await gh.updateRepo(conn, full, { description: "" });
      return `✅ Description cleared for <b>${escapeHtml(full)}</b>.`;
    });
  });

  // Executed by bot.ts's type-to-confirm pending flow after the user
  // types the exact owner/name (see askTypeConfirm in shared.ts).
  registerConfirmAction("gh.repo_delete", async (ctx, args) => {
    const full = str(args, "full");
    await withProvider(ctx, "github", "repos.delete", async (conn) => {
      await gh.deleteRepo(conn, full);
      return `🗑 <b>${escapeHtml(full)}</b> has been deleted.`;
    });
  });
}

export function register(bot: Telegraf) {
  registerGithubConfirmActions();
  bot.command("repos", (ctx) => cmdRepos(ctx, argsOf(ctx)));
  // Pagination callbacks are handled here, not in bot.ts.
  bot.action(/^repos:page:(\d+)$/, (ctx) => cmdRepos(ctx, [String(ctx.match?.[1] ?? "1")]));
  const createRepo = (ctx: Context) => cmdCreateRepo(ctx, argsOf(ctx));
  bot.command(["create-repo", "create_repo"], createRepo);
  bot.command("repo", (ctx) => cmdRepo(ctx, argsOf(ctx)));
  bot.command("file", (ctx) => cmdFile(ctx, argsOf(ctx)));
  bot.command("commit", (ctx) => cmdCommit(ctx, argsOf(ctx)));
  bot.command("branch", (ctx) => cmdBranch(ctx, argsOf(ctx)));
  bot.command("branches", (ctx) => cmdBranches(ctx, argsOf(ctx)));
  bot.command("pr", (ctx) => cmdPr(ctx, argsOf(ctx)));
  bot.command("prs", (ctx) => cmdPrs(ctx, argsOf(ctx)));
  bot.command("issue", (ctx) => cmdIssue(ctx, argsOf(ctx)));
  bot.command("issues", (ctx) => cmdIssues(ctx, argsOf(ctx)));
  bot.command("release", (ctx) => cmdRelease(ctx, argsOf(ctx)));
  bot.command("releases", (ctx) => cmdReleases(ctx, argsOf(ctx)));
  bot.command("workflow", (ctx) => cmdWorkflow(ctx, argsOf(ctx)));
  bot.command("runs", (ctx) => cmdRuns(ctx, argsOf(ctx)));
  bot.command("collaborators", (ctx) => cmdCollaborators(ctx, argsOf(ctx)));
  bot.command("search", (ctx) => cmdSearch(ctx, argsOf(ctx)));
  bot.command("star", (ctx) => cmdStar(ctx, argsOf(ctx)));
  bot.command("unstar", (ctx) => cmdUnstar(ctx, argsOf(ctx)));
  bot.command("fork", (ctx) => cmdFork(ctx, argsOf(ctx)));
  bot.command("commits", (ctx) => cmdCommits(ctx, argsOf(ctx)));
  bot.command(["commit-info", "commit_info"], (ctx) => cmdCommitInfo(ctx, argsOf(ctx)));
  bot.command(["repo-edit", "repo_edit"], (ctx) => cmdRepoEdit(ctx, argsOf(ctx)));
  bot.command(["repo-delete", "repo_delete"], (ctx) => cmdRepoDelete(ctx, argsOf(ctx)));
}

