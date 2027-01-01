/**
 * Shared HTTP plumbing for provider API calls: timeouts, auth headers,
 * and friendly error mapping (401 → "reconnect", 403 → "scopes", …).
 */

export class ProviderError extends Error {
  constructor(
    message: string,
    public status?: number,
    public hint?: string
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * Strip anything token-shaped from provider error text / log tails before
 * it reaches chat or logs. Provider messages sometimes echo credentials
 * back; Tandem never does.
 */
export function redactSecrets(text: string): string {
  return String(text ?? "")
    .replace(/(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]+/g, "$1…")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer …")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|glpat-[A-Za-z0-9_-]+|xox[baprs]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16})\b/g, "…")
    .replace(/([?&](?:token|access_token|api_key|key|secret|password|signature)=)[^&\s"']+/gi, "$1…")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, "…"); // Telegram bot tokens
}

interface FetchOpts {
  method?: string;
  body?: unknown;
  /** Send as application/x-www-form-urlencoded (OAuth token endpoints per RFC 6749). */
  form?: Record<string, string>;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** When true, return the raw Response instead of parsed JSON. */
  raw?: boolean;
  /** "manual" to inspect redirects (e.g. signed-URL log downloads). */
  redirect?: "follow" | "manual";
}

const ALLOWED_HOSTS = new Set([
  "api.github.com", "github.com", "api.vercel.com", "vercel.com",
  "api.cloudflare.com", "dash.cloudflare.com", "api.render.com",
]);

export async function pfetch(url: string, token: string | null, opts: FetchOpts = {}): Promise<any> {
  const { method = "GET", body, form, headers = {}, timeoutMs = 20000, raw = false, redirect = "follow" } = opts;
  // Tokens only ever go to known provider hosts over HTTPS.
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:" || !ALLOWED_HOSTS.has(parsedUrl.hostname))
    throw new ProviderError(`Refusing provider request to ${parsedUrl.hostname}.`);
  let res: Response;
  for (let attempt = 0; ; attempt++) {
  try {
    res = await fetch(url, {
      method,
      redirect,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: "application/json",
        "User-Agent": "Tandem-Bot",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(form !== undefined ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body:
        body !== undefined
          ? JSON.stringify(body)
          : form !== undefined
            ? new URLSearchParams(form).toString()
            : undefined,
    });
  } catch (err) {
    throw new ProviderError(`Network error talking to the provider: ${redactSecrets((err as Error).message)}`);
  }
  // One bounded retry for idempotent reads on transient statuses.
  if (method === "GET" && attempt === 0 && [429, 502, 503].includes(res.status)) {
    const retryAfter = Math.min(2000, Math.max(250, (Number(res.headers.get("retry-after")) || 1) * 1000));
    await res.text().catch(() => "");
    await new Promise((r) => setTimeout(r, retryAfter));
    continue;
  }
  break;
  }

  if (raw) return res;

  const text = (await res.text()).slice(0, 1_000_000);
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text.slice(0, 200) };
  }

  if (!res.ok) throw mapError(res.status, data, url);
  return data;
}

export function mapError(status: number, data: any, url: string): ProviderError {
  const apiMsg = redactSecrets(
    String(data?.message || data?.error?.message || data?.errors?.[0]?.message || data?.error || "")
  ).slice(0, 300);
  const provider = new URL(url).hostname;
  switch (status) {
    case 400:
      return new ProviderError(`The provider rejected the request (400). ${apiMsg}`.trim(), 400);
    case 401:
      return new ProviderError(
        "Your credentials were rejected (401) — they may have expired.",
        401,
        "Run /disconnect then /connect for this provider to refresh the connection."
      );
    case 403:
      return new ProviderError(
        `No permission for that (403). ${apiMsg}`.trim(),
        403,
        "Your token may be missing a scope — check /connections for what Tandem needs."
      );
    case 404:
      return new ProviderError(`Not found (404) on ${provider} — check the name/owner.`, 404);
    case 409:
      return new ProviderError(`Conflict (409): ${apiMsg || "it already exists?"}`, 409);
    case 422:
      return new ProviderError(`Invalid input (422): ${apiMsg}`, 422);
    case 429:
      return new ProviderError("Rate limited by the provider (429) — give it a minute.", 429);
    default:
      return new ProviderError(
        `Provider error (${status}) on ${provider}${apiMsg ? `: ${apiMsg}` : ""}`,
        status
      );
  }
}

/** owner/name parsing for GitHub-style refs. */
export function parseRepo(full: string): { owner: string; repo: string } | null {
  const m = String(full ?? "").trim().match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/);
  if (!m) return null;
  // "." / ".." segments would normalise into a different API endpoint.
  if (m[2] === "." || m[2] === ".." || m[2].includes("..")) return null;
  return { owner: m[1], repo: m[2] };
}

/** Validate a positive integer id from user input (PR/issue/run numbers). */
export function positiveId(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}
