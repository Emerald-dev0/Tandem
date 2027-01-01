/**
 * Credential vault — AES-256-GCM encryption for provider tokens at rest.
 *
 * ENCRYPTION_KEY: 64 hex chars (32 bytes). If it's missing, the bot can
 * generate one for you from Telegram (/connect → Generate) so setup never
 * needs a terminal.
 *
 * Also here: small crypto helpers (random ids, HMAC) used by the OAuth
 * state flow and webhook verification.
 */

import crypto from "node:crypto";

const KEY_ENV = "ENCRYPTION_KEY";

export function vaultReady(): boolean {
  return /^[0-9a-fA-F]{64}$/.test(process.env[KEY_ENV] ?? "");
}

export function generateKey(): string {
  return crypto.randomBytes(32).toString("hex");
}

function getKey(): Buffer {
  const raw = process.env[KEY_ENV];
  if (!vaultReady()) {
    throw new Error(
      `ENCRYPTION_KEY is missing or invalid. Set it in Vercel → Settings → Environment Variables (64 hex chars).`
    );
  }
  return Buffer.from(raw as string, "hex");
}

export function encrypt(plain: string, aad?: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

export function decrypt(packed: string, aad?: string): string {
  const parts = String(packed).split(":");
  if (parts.length !== 4) throw new Error("Malformed vault payload");
  const [v, ivHex, tagHex, dataHex] = parts;
  if (v !== "v1") throw new Error("Unknown vault format");
  if (!/^[0-9a-fA-F]{24}$/.test(ivHex) || !/^[0-9a-fA-F]{32}$/.test(tagHex) || !/^[0-9a-fA-F]*$/.test(dataHex) || dataHex.length % 2)
    throw new Error("Malformed vault payload");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivHex, "hex"));
  if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

// ── Misc crypto helpers ─────────────────────────────────────────────

export function randomHex(bytes = 16): string {
  return crypto.randomBytes(bytes).toString("hex");
}

/** HMAC-SHA256 hex signature with a timing-safe compare on verify. */
export function hmacSign(secret: string, data: string | Buffer): string {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

export function hmacVerify(secret: string, data: string | Buffer, signature: string): boolean {
  if (!secret || !signature) return false;
  const expected = hmacSign(secret, data);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signature.replace(/^sha256=/, ""), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Timing-safe string compare (lengths checked first; never throws). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export function sha256Hex(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
