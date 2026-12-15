import OpenAI from "openai";
import type { AskConfig } from "@shared/schemas/ask";
import { PROVIDER_TIMEOUT_MS } from "./limits";
import type { AiProvider } from "./provider";

function parseJsonObject(raw: string | undefined, what: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new Error(`${what} must be a JSON object`);
}

/** Headers merged into every provider request (e.g. cf-aig-authorization for an authenticated AI Gateway). */
export function extraHeaders(p: Pick<AiProvider, "extraHeaders">): Record<string, string> {
  const o = parseJsonObject(p.extraHeaders, "Extra headers");
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
}

/** Provider-specific request fields merged into every completion call (e.g. `reasoning_effort`, `thinking`, `parallel_tool_calls`). */
export function extraBody(p: Pick<AiProvider, "extraBody">): Record<string, unknown> {
  return parseJsonObject(p.extraBody, "Extra body");
}

/** "none" or blank means: send no Authorization header at all (BYOK gateways substitute their stored key only when it is absent; local servers ignore it). */
export function hasProviderKey(p: Pick<AiProvider, "apiKey">): boolean {
  return !!p.apiKey && p.apiKey.trim().toLowerCase() !== "none";
}

/**
 * Any OpenAI-compatible chat-completions server: Cloudflare AI Gateway,
 * Anthropic's compatibility layer, llama.cpp, OpenRouter… Selected purely by
 * configuration (docs/ask.md): the app's saved settings, else the deployment vars.
 */
export function createAskClient(p: AiProvider, fetchImpl?: typeof fetch, baseUrl = p.baseUrl): OpenAI {
  if (!baseUrl) throw new Error("Ask is not configured: no base URL");
  const keyed = hasProviderKey(p);
  return new OpenAI({
    baseURL: baseUrl,
    apiKey: keyed ? p.apiKey : "none",
    defaultHeaders: keyed ? extraHeaders(p) : { ...extraHeaders(p), Authorization: null },
    maxRetries: 1,
    timeout: PROVIDER_TIMEOUT_MS,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

export function askConfig(p: AiProvider): AskConfig {
  return { label: p.label || p.model || "not configured", model: p.model, transcribe: !!(p.baseUrl && p.transcribeModel) };
}

const GATEWAY_COMPAT = /^(https:\/\/gateway\.ai\.cloudflare\.com\/v1\/[^/]+\/[^/]+)\/compat\/?$/i;

export interface ProviderRoute {
  /** Base URL for the call. */
  baseUrl: string;
  /** Model name as that base URL expects it. */
  model: string;
  /** Prepended to ids from a model list so they match what `model` settings expect. */
  prefix: string;
}

/**
 * Where calls other than chat completions (model list, transcription) go. Cloudflare AI
 * Gateway's /compat endpoint only speaks chat completions with `{provider}/{model}` ids, so
 * for those the gateway's provider route (…/{gateway}/{provider}) is used with the bare
 * model name; `defaultProvider` covers an id without a provider part. Anything else is
 * called as configured.
 */
export function providerRoute(baseUrl: string, model: string, defaultProvider = "openai"): ProviderRoute {
  const m = GATEWAY_COMPAT.exec(baseUrl.trim());
  if (!m) return { baseUrl, model, prefix: "" };
  const slash = model.indexOf("/");
  const provider = slash > 0 ? model.slice(0, slash) : defaultProvider;
  return { baseUrl: `${m[1]}/${provider}`, model: slash > 0 ? model.slice(slash + 1) : model, prefix: `${provider}/` };
}
