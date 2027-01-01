/**
 * Typed data layer — users, connections, OAuth states, watches, alerts,
 * workflow tasks, settings, activity. Backed by store.ts drivers:
 * Neon Postgres in production, memory in dev/tests.
 *
 * Provider tokens are encrypted with the vault before they touch storage —
 * plaintext never leaves vault.ts.
 */

import { getStorage } from "./storage.js";
import { encrypt, decrypt, sha256Hex } from "./vault.js";

export interface TandemUser {
  telegramUserId: number;
  telegramUsername?: string;
  firstName?: string;
  languageCode?: string;
  createdAt: Date;
  lastSeenAt: Date;
  workspaceId: string;
  connectedProviders: string[];
}

export type AuthType = "pat" | "oauth" | "app_install";

export interface StoredConnection {
  provider: string;
  /** Stable per-account id within user+provider. Legacy rows get one derived. */
  accountId: string;
  /** Display label, usually the provider identity. Never a token. */
  label: string;
  /** Who the token belongs to — e.g. "@octocat". */
  identity?: string;
  connectedAt: string;
  lastUsedAt?: string;
  authType: AuthType;
  /** Vercel team scope bound to THIS account, never global. */
  teamId?: string;
  teamSlug?: string;
  /** AES-256-GCM payload (JSON for app_install: {installationId, userTokenEnc?}). */
  tokenEnc: string;
}

export interface ConnectionInfo {
  provider: string;
  accountId: string;
  label: string;
  identity?: string;
  connectedAt: string;
  lastUsedAt?: string;
  authType: AuthType;
  teamId?: string;
  teamSlug?: string;
  active: boolean;
}

export type SaveConnectionMode = "add" | "replace" | "upsert-identity";

export interface PendingState {
  kind: string; // e.g. "token:github"
  startedAt: string;
  tries?: number;
  data?: Record<string, unknown>;
}

export interface UserSettings {
  digestEnabled: boolean;
  notificationsEnabled: boolean;
}

export interface Watch {
  provider: string;
  repo: string; // owner/name
  events: string[];
  createdAt: string;
}

export interface Alert {
  provider: string;
  event: string; // push | pull_request | workflow_run | deployment | issues | '*'
  createdAt: string;
}

export interface TaskStep {
  label: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  detail?: string;
}

export interface Task {
  id: string;
  workflow: string;
  args: string[];
  status: "running" | "done" | "failed" | "partial";
  steps: TaskStep[];
  createdAt: string;
  updatedAt: string;
}

// ── Keys ────────────────────────────────────────────────────────────

const userKey = (id: number) => `tandem:user:${id}`;
const connsKey = (id: number) => `tandem:conns:${id}`;
const pendingKey = (id: number) => `tandem:pending:${id}`;
const settingsKey = (id: number) => `tandem:settings:${id}`;
// Only the hash is stored: a DB read must not reveal live connect links.
const oauthStateKey = (nonce: string) => `tandem:oauth:state:${sha256Hex(nonce)}`;
const watchKey = (id: number, provider: string, repo: string) =>
  `tandem:watch:${id}:${provider}:${repo.toLowerCase()}`;
const alertKey = (id: number, provider: string, event: string) =>
  `tandem:alert:${id}:${provider}:${event}`;
const taskKey = (id: number, taskId: string) => `tandem:task:${id}:${taskId}`;

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

// ── Users ───────────────────────────────────────────────────────────

function revive(input: Record<string, unknown>): TandemUser {
  return {
    ...(input as unknown as TandemUser),
    createdAt: new Date(input.createdAt as string),
    lastSeenAt: new Date(input.lastSeenAt as string),
  };
}

export async function getOrCreateUser(input: {
  telegramUserId: number;
  telegramUsername?: string;
  firstName?: string;
  languageCode?: string;
}): Promise<TandemUser> {
  const kv = getStorage();
  const raw = await kv.get(userKey(input.telegramUserId));
  if (raw) {
    const user = revive(JSON.parse(raw));
    user.lastSeenAt = new Date();
    if (input.telegramUsername) user.telegramUsername = input.telegramUsername;
    if (input.firstName) user.firstName = input.firstName;
    await kv.set(userKey(input.telegramUserId), JSON.stringify(user));
    return user;
  }

  const user: TandemUser = {
    telegramUserId: input.telegramUserId,
    telegramUsername: input.telegramUsername,
    firstName: input.firstName,
    languageCode: input.languageCode,
    createdAt: new Date(),
    lastSeenAt: new Date(),
    workspaceId: `ws_${input.telegramUserId}`,
    connectedProviders: [],
  };
  await kv.set(userKey(input.telegramUserId), JSON.stringify(user));
  await kv.incr("tandem:stats:user_count");
  return user;
}

export async function getUser(telegramUserId: number): Promise<TandemUser | undefined> {
  const raw = await getStorage().get(userKey(telegramUserId));
  return raw ? revive(JSON.parse(raw)) : undefined;
}

export async function userCount(): Promise<number> {
  return Number((await getStorage().get("tandem:stats:user_count")) || 0);
}

export async function listUserIds(): Promise<number[]> {
  const keys = await getStorage().list("tandem:user:");
  return keys.map((k) => Number(k.slice("tandem:user:".length))).filter((n) => Number.isFinite(n));
}

// ── Connections (multi-account) ─────────────────────────────────────
//
// Storage v2 per user: { [provider]: { accounts: StoredConnection[],
// activeAccountId } }. Legacy v1 rows ({ [provider]: StoredConnection })
// are read as a single account and rewritten as v2 on next save, so an
// existing connection keeps working with no re-connect and no data loss.
// Tokens are encrypted with AAD user:provider:accountId; legacy AAD
// (user:provider, then none) still decrypts.

interface ProviderAccounts {
  accounts: StoredConnection[];
  activeAccountId?: string;
}

export function accountIdFor(provider: string, identity?: string): string {
  const norm = (identity ?? "").trim().toLowerCase().replace(/^@/, "");
  if (!norm) return `acct_${sha256Hex(`${provider}:${Date.now()}:${Math.random()}`).slice(0, 12)}`;
  return `acct_${sha256Hex(`${provider}:${norm}`).slice(0, 12)}`;
}

function normalizeConn(provider: string, raw: Partial<StoredConnection>): StoredConnection {
  const identity = raw.identity;
  const accountId = raw.accountId || accountIdFor(provider, identity);
  return {
    provider,
    accountId,
    label: raw.label || identity || provider,
    identity,
    connectedAt: raw.connectedAt || new Date().toISOString(),
    lastUsedAt: raw.lastUsedAt,
    authType: raw.authType || "pat",
    teamId: raw.teamId,
    teamSlug: raw.teamSlug,
    tokenEnc: raw.tokenEnc || "",
  };
}

async function readConns(userId: number): Promise<Record<string, ProviderAccounts>> {
  const raw = await getStorage().get(connsKey(userId));
  if (!raw) return {};
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const out: Record<string, ProviderAccounts> = {};
  for (const [provider, value] of Object.entries(parsed)) {
    if (value && typeof value === "object" && Array.isArray((value as ProviderAccounts).accounts)) {
      const v = value as ProviderAccounts;
      const accounts = v.accounts.map((a) => normalizeConn(provider, a));
      out[provider] = {
        accounts,
        activeAccountId: accounts.some((a) => a.accountId === v.activeAccountId)
          ? v.activeAccountId
          : accounts[0]?.accountId,
      };
    } else if (value && typeof value === "object") {
      const account = normalizeConn(provider, value as Partial<StoredConnection>);
      out[provider] = { accounts: [account], activeAccountId: account.accountId };
    }
  }
  return out;
}

async function writeConns(userId: number, conns: Record<string, ProviderAccounts>): Promise<void> {
  await getStorage().set(connsKey(userId), JSON.stringify(conns));
  const user = await getUser(userId);
  if (user) {
    user.connectedProviders = Object.entries(conns)
      .filter(([, v]) => v.accounts.length > 0)
      .map(([provider]) => provider);
    await getStorage().set(userKey(userId), JSON.stringify(user));
  }
}

function pickAccount(
  entry: ProviderAccounts | undefined,
  accountId?: string
): StoredConnection | undefined {
  if (!entry || entry.accounts.length === 0) return undefined;
  if (accountId) return entry.accounts.find((a) => a.accountId === accountId);
  return entry.accounts.find((a) => a.accountId === entry.activeAccountId) ?? entry.accounts[0];
}

export async function saveConnection(
  userId: number,
  provider: string,
  token: string,
  identity?: string,
  authType: AuthType = "pat",
  opts: { mode?: SaveConnectionMode; accountId?: string; label?: string; teamId?: string; teamSlug?: string } = {}
): Promise<ConnectionInfo> {
  const conns = await readConns(userId);
  const entry = conns[provider] ?? { accounts: [] };
  const mode = opts.mode ?? "upsert-identity";
  const derivedId = accountIdFor(provider, identity);

  let target: StoredConnection | undefined;
  if (mode === "replace") {
    target = pickAccount(entry, opts.accountId);
  } else if (mode === "upsert-identity") {
    target =
      entry.accounts.find((a) => a.accountId === (opts.accountId ?? derivedId)) ??
      (identity
        ? entry.accounts.find(
            (a) => (a.identity ?? "").toLowerCase().replace(/^@/, "") === identity.toLowerCase().replace(/^@/, "")
          )
        : undefined);
  } else if (opts.accountId) {
    // add with an explicit slot: only that slot may be overwritten.
    target = entry.accounts.find((a) => a.accountId === opts.accountId);
  }

  const accountId = target?.accountId ?? opts.accountId ?? derivedId;
  const now = new Date().toISOString();
  const account: StoredConnection = {
    provider,
    accountId,
    label: opts.label || identity || target?.label || provider,
    identity: identity ?? target?.identity,
    connectedAt: target?.connectedAt ?? now,
    lastUsedAt: now,
    authType,
    teamId: opts.teamId ?? target?.teamId,
    teamSlug: opts.teamSlug ?? target?.teamSlug,
    tokenEnc: encrypt(token.trim(), `${userId}:${provider}:${accountId}`),
  };
  entry.accounts = [...entry.accounts.filter((a) => a.accountId !== accountId), account];
  entry.activeAccountId = accountId;
  conns[provider] = entry;
  await writeConns(userId, conns);
  return { ...account, tokenEnc: undefined as never, active: true } as unknown as ConnectionInfo;
}

export async function getConnection(
  userId: number,
  provider: string,
  accountId?: string
): Promise<
  | (ConnectionInfo & { token: string })
  | undefined
> {
  const conns = await readConns(userId);
  const conn = pickAccount(conns[provider], accountId);
  if (!conn) return undefined;
  let token: string;
  try {
    token = decrypt(conn.tokenEnc, `${userId}:${provider}:${conn.accountId}`);
  } catch {
    try {
      token = decrypt(conn.tokenEnc, `${userId}:${provider}`); // v1 AAD
    } catch {
      token = decrypt(conn.tokenEnc); // pre-AAD rows
    }
  }
  const { tokenEnc: _drop, ...info } = conn;
  return { ...info, active: conns[provider].activeAccountId === conn.accountId, token };
}

/** List every account WITHOUT tokens — safe to display. */
export async function listConnections(userId: number, provider?: string): Promise<ConnectionInfo[]> {
  const conns = await readConns(userId);
  const out: ConnectionInfo[] = [];
  for (const [prov, entry] of Object.entries(conns)) {
    if (provider && prov !== provider) continue;
    for (const account of entry.accounts) {
      const { tokenEnc: _drop, ...info } = account;
      out.push({ ...info, active: entry.activeAccountId === account.accountId });
    }
  }
  return out;
}

export async function setActiveAccount(
  userId: number,
  provider: string,
  accountId: string
): Promise<ConnectionInfo | undefined> {
  const conns = await readConns(userId);
  const entry = conns[provider];
  const account = entry?.accounts.find((a) => a.accountId === accountId);
  if (!entry || !account) return undefined;
  entry.activeAccountId = accountId;
  account.lastUsedAt = new Date().toISOString();
  await writeConns(userId, conns);
  const { tokenEnc: _drop, ...info } = account;
  return { ...info, active: true };
}

export async function updateConnectionMeta(
  userId: number,
  provider: string,
  accountId: string | undefined,
  patch: { label?: string; teamId?: string; teamSlug?: string }
): Promise<ConnectionInfo | undefined> {
  const conns = await readConns(userId);
  const entry = conns[provider];
  const account = pickAccount(entry, accountId);
  if (!entry || !account) return undefined;
  if (patch.label) account.label = patch.label;
  if (patch.teamId !== undefined) account.teamId = patch.teamId || undefined;
  if (patch.teamSlug !== undefined) account.teamSlug = patch.teamSlug || undefined;
  await writeConns(userId, conns);
  const { tokenEnc: _drop, ...info } = account;
  return { ...info, active: entry.activeAccountId === account.accountId };
}

/** Remove ONE account (active by default). Other accounts are untouched. */
export async function removeConnection(
  userId: number,
  provider: string,
  accountId?: string
): Promise<ConnectionInfo | undefined> {
  const conns = await readConns(userId);
  const entry = conns[provider];
  const target = pickAccount(entry, accountId);
  if (!entry || !target) return undefined;
  entry.accounts = entry.accounts.filter((a) => a.accountId !== target.accountId);
  if (entry.activeAccountId === target.accountId) {
    entry.activeAccountId = entry.accounts[0]?.accountId;
  }
  if (entry.accounts.length === 0) delete conns[provider];
  await writeConns(userId, conns);
  const { tokenEnc: _drop, ...info } = target;
  return { ...info, active: false };
}

// ── Conversation state (survives cold starts) ───────────────────────

const PENDING_TTL_MS = 10 * 60 * 1000;
export async function getPending(userId: number): Promise<PendingState | undefined> {
  const raw = await getStorage().get(pendingKey(userId));
  if (!raw) return undefined;
  const pending = JSON.parse(raw) as PendingState;
  if (Date.now() - new Date(pending.startedAt).getTime() > PENDING_TTL_MS) {
    await clearPending(userId);
    return undefined;
  }
  return pending;
}

export async function setPending(userId: number, state: PendingState): Promise<void> {
  await getStorage().set(pendingKey(userId), JSON.stringify(state));
}

export async function clearPending(userId: number): Promise<void> {
  await getStorage().del(pendingKey(userId));
}

// ── OAuth state (single-use, TTL-bounded) ───────────────────────────

export interface OAuthState {
  userId: number;
  provider: string;
  /** add = new account slot, replace = overwrite accountId only. */
  mode?: SaveConnectionMode;
  accountId?: string;
}

export async function saveOAuthState(
  nonce: string,
  userId: number,
  provider: string,
  opts: { mode?: SaveConnectionMode; accountId?: string } = {}
): Promise<void> {
  await getStorage().set(
    oauthStateKey(nonce),
    JSON.stringify({ userId, provider, mode: opts.mode, accountId: opts.accountId, createdAt: new Date().toISOString() })
  );
}

function parseOAuthState(raw: string | null): OAuthState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as OAuthState & { createdAt: string };
    if (Date.now() - new Date(parsed.createdAt).getTime() > OAUTH_STATE_TTL_MS) return null;
    if (!Number.isFinite(parsed.userId) || !parsed.provider) return null;
    return { userId: parsed.userId, provider: parsed.provider, mode: parsed.mode, accountId: parsed.accountId };
  } catch {
    return null;
  }
}

/** Look without consuming (OAuth start step). Never extends the TTL. */
export async function peekOAuthState(nonce: string): Promise<OAuthState | null> {
  return parseOAuthState(await getStorage().get(oauthStateKey(nonce)));
}

export async function consumeOAuthState(
  nonce: string
): Promise<OAuthState | null> {
  // Atomic get+delete: concurrent callbacks cannot both spend one state.
  return parseOAuthState(await getStorage().consume(oauthStateKey(nonce)));
}

// ── Settings ────────────────────────────────────────────────────────

export async function getSettings(userId: number): Promise<UserSettings> {
  const raw = await getStorage().get(settingsKey(userId));
  const defaults: UserSettings = { digestEnabled: false, notificationsEnabled: false };
  return raw ? { ...defaults, ...(JSON.parse(raw) as Partial<UserSettings>) } : defaults;
}

export async function setSettings(userId: number, patch: Partial<UserSettings>): Promise<void> {
  const current = await getSettings(userId);
  await getStorage().set(settingsKey(userId), JSON.stringify({ ...current, ...patch }));
}

// ── Activity (audit trail) ──────────────────────────────────────────

export async function logActivity(
  userId: number,
  provider: string | null,
  action: string,
  detail?: string
): Promise<void> {
  await getStorage().insertActivity({
    userId,
    provider,
    action,
    detail: detail ?? null,
    createdAt: new Date().toISOString(),
  });
}

export async function listActivity(
  userId: number,
  limit = 10
): Promise<{ provider: string | null; action: string; detail: string | null; createdAt: string }[]> {
  return getStorage().listActivity(userId, limit);
}

// ── Watches (repos the user wants events for) ───────────────────────

export async function addWatch(userId: number, provider: string, repo: string, events: string[]): Promise<void> {
  const watch: Watch = { provider, repo, events, createdAt: new Date().toISOString() };
  await getStorage().set(watchKey(userId, provider, repo), JSON.stringify(watch));
}

export async function removeWatch(userId: number, provider: string, repo: string): Promise<void> {
  await getStorage().del(watchKey(userId, provider, repo));
}

export async function listWatches(userId: number): Promise<Watch[]> {
  const keys = await getStorage().list(`tandem:watch:${userId}:`);
  const out: Watch[] = [];
  for (const k of keys) {
    const raw = await getStorage().get(k);
    if (raw) out.push(JSON.parse(raw) as Watch);
  }
  return out;
}

/** All users watching a given repo (used by the GitHub webhook receiver). */
export async function listWatchesForRepo(provider: string, repo: string): Promise<{ userId: number; watch: Watch }[]> {
  const kv = getStorage();
  const keys = await kv.list(`tandem:watch:`);
  const needle = `:${provider}:${repo.toLowerCase()}`;
  const out: { userId: number; watch: Watch }[] = [];
  for (const k of keys) {
    if (!k.endsWith(needle)) continue;
    const raw = await kv.get(k);
    if (!raw) continue;
    const userId = Number(k.split(":")[2]);
    if (Number.isFinite(userId)) out.push({ userId, watch: JSON.parse(raw) as Watch });
  }
  return out;
}

// ── Alerts (which events should notify) ─────────────────────────────

export async function addAlert(userId: number, provider: string, event: string): Promise<void> {
  const alert: Alert = { provider, event, createdAt: new Date().toISOString() };
  await getStorage().set(alertKey(userId, provider, event), JSON.stringify(alert));
}

export async function removeAlert(userId: number, provider: string, event: string): Promise<void> {
  await getStorage().del(alertKey(userId, provider, event));
}

export async function listAlerts(userId: number): Promise<Alert[]> {
  const keys = await getStorage().list(`tandem:alert:${userId}:`);
  const out: Alert[] = [];
  for (const k of keys) {
    const raw = await getStorage().get(k);
    if (raw) out.push(JSON.parse(raw) as Alert);
  }
  return out;
}

/** Users whose alerts match a provider event (used by the webhook receiver). */
export async function listAlertsForEvent(provider: string, event: string): Promise<{ userId: number; alert: Alert }[]> {
  const kv = getStorage();
  const keys = await kv.list(`tandem:alert:${""}`.replace(/:$/, ":")); // "tandem:alert:"
  const out: { userId: number; alert: Alert }[] = [];
  for (const k of keys) {
    const raw = await kv.get(k);
    if (!raw) continue;
    const alert = JSON.parse(raw) as Alert;
    if (alert.provider !== provider && alert.provider !== "*") continue;
    if (alert.event !== event && alert.event !== "*") continue;
    const userId = Number(k.split(":")[2]);
    if (Number.isFinite(userId)) out.push({ userId, alert });
  }
  return out;
}

// ── Workflow tasks ──────────────────────────────────────────────────

export async function saveTask(userId: number, task: Task): Promise<void> {
  await getStorage().set(taskKey(userId, task.id), JSON.stringify(task));
}

export async function getTask(userId: number, taskId: string): Promise<Task | undefined> {
  const raw = await getStorage().get(taskKey(userId, taskId));
  return raw ? (JSON.parse(raw) as Task) : undefined;
}

export async function listTasks(userId: number, limit = 10): Promise<Task[]> {
  const keys = await getStorage().list(`tandem:task:${userId}:`);
  const out: Task[] = [];
  for (const k of keys) {
    const raw = await getStorage().get(k);
    if (raw) out.push(JSON.parse(raw) as Task);
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, limit);
}

// ── Bot identity (for OAuth deep links back to Telegram) ────────────

export async function setBotUsername(username: string): Promise<void> {
  await getStorage().set("tandem:bot:username", username.replace(/^@/, ""));
}

export async function getBotUsername(): Promise<string | undefined> {
  return (await getStorage().get("tandem:bot:username")) ?? undefined;
}

// ── Persisted confirmations (survive serverless instances) ─────────

export interface StoredConfirmation {
  kind: string;
  argsEnc: string;
  ownerId: number;
  chatId: number;
  expiresAt: number;
  /** Account the action was confirmed against; execution must re-check it. */
  provider?: string;
  accountId?: string;
  accountLabel?: string;
}

const confirmKey = (id: string) => `tandem:confirm:${id}`;

export async function saveConfirmation(id: string, entry: StoredConfirmation): Promise<void> {
  await getStorage().set(confirmKey(id), JSON.stringify(entry));
}

/** Atomic single-use consume. Expired entries are deleted and rejected. */
export async function consumeConfirmation(id: string): Promise<StoredConfirmation | null> {
  const raw = await getStorage().consume(confirmKey(id));
  if (!raw) return null;
  try {
    const entry = JSON.parse(raw) as StoredConfirmation;
    if (Date.now() > entry.expiresAt) return null;
    return entry;
  } catch {
    return null;
  }
}

// ── Opportunistic TTL cleanup ───────────────────────────────────────

/**
 * Delete expired OAuth states, confirmations, pending states, old tasks
 * and webhook delivery dedup keys. Bounded scan; safe to call from cron
 * or occasionally on write paths. Returns how many keys were removed.
 */
export async function cleanupExpiredKeys(maxScan = 500): Promise<number> {
  const kv = getStorage();
  let removed = 0;
  const now = Date.now();
  const prefixes: [string, number][] = [
    ["tandem:oauth:state:", OAUTH_STATE_TTL_MS],
    ["tandem:confirm:", 10 * 60 * 1000],
    ["tandem:pending:", PENDING_TTL_MS],
    ["tandem:delivery:", 7 * 24 * 3600 * 1000],
    ["tandem:update:", 7 * 24 * 3600 * 1000],
  ];
  for (const [prefix, ttl] of prefixes) {
    const keys = (await kv.list(prefix).catch(() => [] as string[])).slice(0, maxScan);
    for (const k of keys) {
      const raw = await kv.get(k).catch(() => null);
      if (!raw) continue;
      let created = NaN;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const stamp = parsed.createdAt ?? parsed.startedAt ?? parsed.expiresAt;
        created = typeof stamp === "number" ? stamp - ttl : new Date(String(stamp)).getTime();
      } catch {
        created = NaN; // dedup markers are plain "1"; age unknown, keep
      }
      if (Number.isFinite(created) && now - created > ttl) {
        await kv.del(k).catch(() => {});
        removed++;
      }
    }
  }
  return removed;
}
