import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { DremioSettings } from "@/lib/connections";
import { DREMIO_SESSION_HOURS } from "@/lib/dremio";
import { ConnectionError } from "./connections";

export const DREMIO_COOKIE = "insightful_dremio";
const LIFETIME_SECONDS = DREMIO_SESSION_HOURS * 60 * 60;
// Browsers limit a cookie to about 4,096 bytes including its name and attributes.
const MAX_TOKEN_CHARS = 2000;
const CONTEXT = Buffer.from("insightful:dremio-session:v1");

export type DremioSession = {
  token: string;
  expiresAt: number;
  /** Identifies the token without revealing it; keys caches and saved results. */
  owner: string;
};

function ownerOf(baseUrl: string, token: string): string {
  return createHash("sha256").update(`${baseUrl}\n${token}`).digest("hex");
}

function sessionKey(): Buffer {
  const secret = process.env.CONFIG_ADMIN_TOKEN;
  if (!secret || secret.length < 32) {
    throw new ConnectionError("Dremio connections need CONFIG_ADMIN_TOKEN (at least 32 characters) on the server. Ask an administrator to set it.", 503);
  }
  return Buffer.from(hkdfSync("sha256", secret, "", CONTEXT, 32));
}

export function parseDremioToken(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new ConnectionError("Enter your Dremio personal access token.");
  const token = value.trim();
  if (token.length > MAX_TOKEN_CHARS || !/^[\x21-\x7e]+$/.test(token)) {
    throw new ConnectionError("This does not look like a Dremio personal access token. Copy the whole token, without spaces or line breaks.");
  }
  return token;
}

function cookie(request: Request, value: string, maxAge: number): string {
  const host = (request.headers.get("host") ?? new URL(request.url).host).replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  // Safari does not store Secure cookies for plain-HTTP localhost, so only loopback development omits the flag.
  const loopback = host === "localhost" || host === "::1" || /^127\./.test(host);
  return `${DREMIO_COOKIE}=${value}; Path=/api; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${loopback ? "" : "; Secure"}`;
}

/** Encrypts the token into a cookie that page scripts cannot read. The lifetime is fixed and not extended by use. */
export function createDremioSession(request: Request, settings: Pick<DremioSettings, "baseUrl">, token: string) {
  const expiresAt = Date.now() + LIFETIME_SECONDS * 1000;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sessionKey(), iv).setAAD(CONTEXT);
  const sealed = Buffer.concat([cipher.update(JSON.stringify({ token, baseUrl: settings.baseUrl, expiresAt }), "utf8"), cipher.final()]);
  return { expiresAt, owner: ownerOf(settings.baseUrl, token), cookie: cookie(request, Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url"), LIFETIME_SECONDS) };
}

export function clearDremioSession(request: Request): string {
  return cookie(request, "", 0);
}

/** The current session, or undefined when there is none, it expired, or it belongs to another Dremio server. */
export function findDremioSession(request: Request, settings: Pick<DremioSettings, "baseUrl">): DremioSession | undefined {
  const value = request.headers.get("cookie")?.split(";").map((item) => item.trim()).find((item) => item.startsWith(`${DREMIO_COOKIE}=`))?.slice(DREMIO_COOKIE.length + 1);
  if (!value) return undefined;
  const key = sessionKey();
  let session: { token: string; baseUrl: string; expiresAt: number };
  try {
    const sealed = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(CONTEXT).setAuthTag(sealed.subarray(12, 28));
    session = JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8"));
  } catch { return undefined; }
  if (session.expiresAt <= Date.now() || session.baseUrl !== settings.baseUrl) return undefined;
  return {
    token: session.token, expiresAt: session.expiresAt, owner: ownerOf(session.baseUrl, session.token),
  };
}

export function requireDremioSession(request: Request, settings: Pick<DremioSettings, "baseUrl">): DremioSession {
  const session = findDremioSession(request, settings);
  if (!session) throw new ConnectionError(`Connect to Dremio to continue. Connections end after ${DREMIO_SESSION_HOURS} hours.`, 401);
  return session;
}
