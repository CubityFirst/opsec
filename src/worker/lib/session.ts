import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { sign, verify } from "hono/jwt";
import { isSignedOutPath } from "@shared/auth";
import { withPreferenceDefaults } from "@shared/schemas/preferences";
import type { AuthUser } from "@shared/types";
import type { AppVars } from "../env";
import { ApiError } from "./errors";

export const SESSION_COOKIE = "opsec_session";
/** Short-lived cookie holding the PKCE verifier, state and nonce between /login and /callback. */
export const TX_COOKIE = "opsec_oidc_tx";
/**
 * The provider's raw id_token from the last sign-in, kept only to send as `id_token_hint` on
 * RP-initiated logout so the provider ends its own session without a confirm page. Scoped to
 * the logout route, the only one that reads it; never used for identity (the session cookie is).
 */
export const ID_TOKEN_COOKIE = "opsec_id_token";
const ID_TOKEN_COOKIE_PATH = "/api/auth/logout";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const TX_TTL_SECONDS = 10 * 60;

/** What the session cookie carries. Derived only from a verified id_token; keyed on `sub`. */
export interface SessionUser {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
  roles: string[];
}

export type AuthMode = "open" | "oidc";

/**
 * Unset or "open" is open access (see cloudflare.config.ts); "oidc" enables sign-in. Any
 * other value is a misconfiguration and fails closed with a 500 rather than
 * silently opening the instance.
 */
export function authMode(env: Pick<AppVars, "AUTH_MODE">): AuthMode {
  const v = (env.AUTH_MODE ?? "").trim().toLowerCase();
  if (v === "" || v === "open") return "open";
  if (v === "oidc") return "oidc";
  throw new ApiError(500, "internal", `Unrecognised AUTH_MODE "${env.AUTH_MODE}": use "open" or "oidc".`);
}

/** The single implicit user of an open-access instance. Everything is attributed to it. */
export const OPEN_USER: SessionUser = { sub: "local", email: null, emailVerified: false, name: "Owner", picture: null, roles: ["admin"] };

export function authInfo(env: Pick<AppVars, "AUTH_MODE" | "AUTH_PROVIDER_LABEL">): { authMode: AuthMode; providerLabel: string } {
  return { authMode: authMode(env), providerLabel: env.AUTH_PROVIDER_LABEL || "SSO" };
}

export function isAdmin(user: SessionUser | null | undefined): boolean {
  return !!user && user.roles.includes("admin");
}

/**
 * Access policy. When ACCESS_ALLOWED_EMAILS (comma-separated, case-insensitive) names anyone,
 * it is the whole policy: only a verified email on it gets in, whatever roles the account
 * carries. The `admin` role is the provider's own flag, shared by every app that signs in
 * through it, so on its own it decides what someone may do here (`requireAdmin`), never
 * whether they get in. With no list at all, the provider's admins are the only people let in.
 */
export function isAllowed(user: SessionUser | null | undefined, env: Pick<AppVars, "ACCESS_ALLOWED_EMAILS">): boolean {
  if (!user) return false;
  const allowed = (env.ACCESS_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return isAdmin(user);
  return !!user.email && user.emailVerified && allowed.includes(user.email.toLowerCase());
}

export const NOT_ALLOWED_MESSAGE = "This account is not allowed to use opsec▮.";

/** The cookie-signing secret; oidc mode cannot run without it. */
export function sessionSecret(env: Pick<AppVars, "SESSION_SECRET">): string {
  if (!env.SESSION_SECRET) {
    throw new ApiError(500, "internal", "Sign-in is not configured: SESSION_SECRET is missing. Set it with `npx wrangler secret put SESSION_SECRET --name opsec` (any long random string).");
  }
  if (env.SESSION_SECRET.length < 32) {
    throw new ApiError(500, "internal", "SESSION_SECRET is too short: use at least 32 characters (e.g. `openssl rand -base64 48`).");
  }
  return env.SESSION_SECRET;
}

export function toAuthUser(user: SessionUser, preferences: unknown, env: Pick<AppVars, "AUTH_MODE" | "AUTH_PROVIDER_LABEL">): AuthUser {
  return { ...user, isAdmin: isAdmin(user), preferences: withPreferenceDefaults(preferences), ...authInfo(env) };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function signSession(user: SessionUser, secret: string, ttl = SESSION_TTL_SECONDS): Promise<string> {
  const iat = nowSeconds();
  return sign({ ...user, iat, exp: iat + ttl }, secret, "HS256");
}

export async function verifySession(token: string, secret: string): Promise<SessionUser | null> {
  try {
    const p = (await verify(token, secret, "HS256")) as Record<string, unknown>;
    if (typeof p.sub !== "string" || !p.sub) return null;
    return {
      sub: p.sub,
      email: typeof p.email === "string" ? p.email : null,
      emailVerified: p.emailVerified === true,
      name: typeof p.name === "string" ? p.name : null,
      picture: typeof p.picture === "string" ? p.picture : null,
      roles: Array.isArray(p.roles) ? p.roles.filter((r): r is string => typeof r === "string") : [],
    };
  } catch {
    return null;
  }
}

export interface LoginTx {
  verifier: string;
  state: string;
  nonce: string;
  next: string;
}

export async function signTx(tx: LoginTx, secret: string): Promise<string> {
  const iat = nowSeconds();
  return sign({ ...tx, iat, exp: iat + TX_TTL_SECONDS }, secret, "HS256");
}

export async function verifyTx(token: string, secret: string): Promise<LoginTx | null> {
  try {
    const p = (await verify(token, secret, "HS256")) as Record<string, unknown>;
    if ([p.verifier, p.state, p.nonce, p.next].some((v) => typeof v !== "string")) return null;
    return { verifier: p.verifier as string, state: p.state as string, nonce: p.nonce as string, next: p.next as string };
  } catch {
    return null;
  }
}

function secure(c: Context): boolean {
  return new URL(c.req.url).protocol === "https:";
}

/** Attributes shared by setting and deleting a cookie, so a deletion always matches what was set. */
function cookieAttrs(c: Context, path: string) {
  return { httpOnly: true, secure: secure(c), sameSite: "Lax", path } as const;
}

export function setSessionCookie(c: Context, token: string) {
  setCookie(c, SESSION_COOKIE, token, { ...cookieAttrs(c, "/"), maxAge: SESSION_TTL_SECONDS });
}

/** Also drops the id_token kept for sign-out: it belongs to the session it came with. */
export function clearSessionCookie(c: Context) {
  deleteCookie(c, SESSION_COOKIE, cookieAttrs(c, "/"));
  deleteCookie(c, ID_TOKEN_COOKIE, cookieAttrs(c, ID_TOKEN_COOKIE_PATH));
}

/**
 * Lives as long as the session, not the token: the provider accepts an expired id_token as a
 * logout hint, so cutting this short would only bring back its confirm page.
 */
export function setIdTokenCookie(c: Context, idToken: string) {
  setCookie(c, ID_TOKEN_COOKIE, idToken, { ...cookieAttrs(c, ID_TOKEN_COOKIE_PATH), maxAge: SESSION_TTL_SECONDS });
}

export function readIdTokenCookie(c: Context): string | undefined {
  return getCookie(c, ID_TOKEN_COOKIE);
}

export function setTxCookie(c: Context, token: string) {
  setCookie(c, TX_COOKIE, token, { ...cookieAttrs(c, "/api/auth"), maxAge: TX_TTL_SECONDS });
}

export function readTxCookie(c: Context): string | undefined {
  return getCookie(c, TX_COOKIE);
}

export function clearTxCookie(c: Context) {
  deleteCookie(c, TX_COOKIE, cookieAttrs(c, "/api/auth"));
}

export function readSessionCookie(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

/**
 * Post-login destination: a path on this origin, normalised, or "/". Rejects scheme-relative
 * ("//evil") and backslash ("/\evil") tricks, control characters (browsers drop tabs and
 * newlines when resolving a Location, so "/\t/evil" would become "//evil"), dot segments that
 * collapse into another host, API routes and the signed-out page.
 */
export function safeNext(raw: string | undefined | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  const base = "http://x";
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return "/";
  }
  if (url.origin !== base || url.pathname.startsWith("//")) return "/";
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return "/";
  if (isSignedOutPath(url.pathname)) return "/";
  return url.pathname + url.search;
}
