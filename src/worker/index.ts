import { Hono, type Context } from "hono";
import { brandShortName } from "@shared/schemas/branding";
import { getDb } from "./db";
import type { AppEnv } from "./env";
import { ApiError, errorHandler } from "./lib/errors";
import { isLocalDev, rejectCrossSite, requireAuth, sessionMiddleware } from "./middleware/auth";
import { TRANSCRIBE_BODY_LIMIT } from "./services/ask/transcribe";
import { resolveBranding } from "./services/branding";
import activity from "./routes/activity";
import aiSettings from "./routes/ai-settings";
import mcp from "./routes/mcp";
import tokens from "./routes/tokens";
import { registerApp } from "./app-ref";
import ask from "./routes/ask";
import auth from "./routes/auth";
import bets from "./routes/bets";
import branding from "./routes/branding";
import calendar from "./routes/calendar";
import calendarFeeds from "./routes/calendar-feeds";
import reminders from "./routes/reminders";
import gifts from "./routes/gifts";
import contacts from "./routes/contacts";
import dev from "./routes/dev";
import files from "./routes/files";
import interactions from "./routes/interactions";
import lifeEvents from "./routes/life-events";
import map from "./routes/map";
import relationshipTypes from "./routes/relationship-types";
import relationships from "./routes/relationships";
import search from "./routes/search";
import tags from "./routes/tags";
import timeline from "./routes/timeline";

const app = new Hono<AppEnv>();

const CANONICAL_HOST = "opsec.cubityfir.st";
const LEGACY_HOSTS = new Set(["nexus.cubityfir.st"]);

app.onError(errorHandler);

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  // The app used to live at nexus.cubityfir.st; keep bookmarks and the old OIDC
  // redirect URI working by sending everything to the canonical host.
  if (LEGACY_HOSTS.has(url.hostname)) {
    url.hostname = CANONICAL_HOST;
    return c.redirect(url.toString(), 308);
  }
  await next();
});
app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404));

// Baseline security headers on every response (pages, assets and API). The CSP
// allows only same-origin scripts; images may come from the identity provider
// (avatar URLs) and from in-page blobs (image previews, avatar cropping).
const SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(self), geolocation=(self), payment=(), usb=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
};
// The Vite dev server injects an inline module script (the React refresh
// preamble) into index.html and talks HMR over a websocket; a strict script-src
// blanks the page. Only a local dev server ever gets this relaxed policy.
const DEV_SECURITY_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
  "Content-Security-Policy": SECURITY_HEADERS["Content-Security-Policy"]!.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'").replace(
    "connect-src 'self'",
    "connect-src 'self' ws: wss:",
  ),
};
function securityHeaders(c: Context<AppEnv>): Record<string, string> {
  return isLocalDev(new URL(c.req.url), c.env) ? DEV_SECURITY_HEADERS : SECURITY_HEADERS;
}
/** Copy of `res` with the security headers added (responses from bindings have immutable headers). */
function withSecurityHeaders(res: Response, headers: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}
app.use("*", async (c, next) => {
  await next();
  try {
    for (const [k, v] of Object.entries(securityHeaders(c))) if (!c.res.headers.has(k)) c.res.headers.set(k, v);
  } catch {
    /* immutable headers (binding responses): handled where the response is produced */
  }
});

app.use("/api/*", async (c, next) => {
  c.set("db", getDb(c.env.DB));
  await next();
});
// Sign-in state for every API request, then a hard gate for everything that is
// not public (health, /api/auth/*, and local seeding in development).
// Body size ceiling for JSON routes; uploads, Ask (images) and dictation (audio) have their own limits.
const JSON_BODY_LIMIT = 1024 * 1024;
const ASK_BODY_LIMIT = 12 * 1024 * 1024;
app.use("/api/*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  const isUpload = /^\/api\/contacts\/[^/]+\/avatar$/.test(path) || /^\/api\/interactions\/[^/]+\/files$/.test(path);
  if (!isUpload && c.req.method !== "GET" && c.req.method !== "HEAD") {
    // Dictation also counts the body as it streams (readLimited in routes/ask.ts), which
    // covers uploads that arrive without a Content-Length.
    const limit = path === "/api/ask" ? ASK_BODY_LIMIT : path === "/api/ask/transcribe" ? TRANSCRIBE_BODY_LIMIT : JSON_BODY_LIMIT;
    const len = Number(c.req.header("content-length") ?? "0");
    if (len > limit) throw ApiError.tooLarge(`Request body exceeds ${Math.round(limit / 1024 / 1024)} MB`);
  }
  await next();
});
app.use("/api/*", rejectCrossSite);
app.use("/api/*", sessionMiddleware);
app.use("/api/*", requireAuth);

app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api", auth);
app.route("/api", contacts);
app.route("/api", tags);
app.route("/api", relationshipTypes);
app.route("/api", relationships);
app.route("/api", interactions);
app.route("/api", lifeEvents);
app.route("/api", bets);
app.route("/api", reminders);
app.route("/api", gifts);
app.route("/api", map);
app.route("/api", activity);
app.route("/api", timeline);
app.route("/api", files);
app.route("/api", search);
app.route("/api", dev);
app.route("/api", ask);
app.route("/api", aiSettings);
app.route("/api", branding);
app.route("/api", tokens);
app.route("/api", calendarFeeds);
// MCP lives outside /api: it authenticates with API tokens only (see routes/mcp.ts).
app.route("/", mcp);
// So does the iCalendar feed: its secret key is the credential (see routes/calendar.ts).
app.route("/", calendar);

/**
 * The installed app wears the instance's own name: the static manifest is the
 * template and the saved branding overrides the two name fields. Anything that
 * goes wrong (no ASSETS binding, unreadable JSON, D1 down) falls through to the
 * file as written.
 */
app.get("/manifest.webmanifest", async (c) => {
  if (!c.env.ASSETS) return c.notFound();
  const res = await c.env.ASSETS.fetch(new Request(new URL("/manifest.webmanifest", c.req.url), { headers: c.req.raw.headers }));
  const headers = securityHeaders(c);
  if (!res.ok) return withSecurityHeaders(res, headers);
  try {
    const manifest = (await res.clone().json()) as Record<string, unknown>;
    const { branding } = await resolveBranding(getDb(c.env.DB));
    const body = JSON.stringify({ ...manifest, name: branding.name, short_name: brandShortName(branding) });
    return new Response(body, { headers: { ...headers, "content-type": "application/manifest+json", "cache-control": "no-cache" } });
  } catch {
    return withSecurityHeaders(res, headers);
  }
});

// Static assets normally never reach the Worker (see `assets` in cloudflare.config.ts);
// this is a belt-and-braces fallback for environments without the binding. An
// unknown /api route is a JSON 404, never the SPA shell the assets binding would
// hand back under single-page-application not-found handling.
app.get("*", async (c) => {
  if (c.env.ASSETS && !new URL(c.req.url).pathname.startsWith("/api/")) {
    return withSecurityHeaders(await c.env.ASSETS.fetch(c.req.raw), securityHeaders(c));
  }
  return c.notFound();
});

registerApp(app);

export default app;
