import { z } from "zod";
import { nonBlank } from "./common";

/** Empty, or a JSON object literal. */
const jsonObjectText = z
  .string()
  .trim()
  .max(10_000)
  .refine((s) => {
    if (!s) return true;
    try {
      const v = JSON.parse(s);
      return !!v && typeof v === "object" && !Array.isArray(v);
    } catch {
      return false;
    }
  }, "Must be a JSON object");

/**
 * Provider settings edited in the UI. Secrets follow "omit to keep" semantics:
 * leave `apiKey` / `extraHeaders` out to keep what is active, send "" to clear.
 */
export const aiSettingsUpdateSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .url("Must be a URL")
    .max(500)
    .refine((u) => /^https?:\/\//i.test(u), "Must start with http:// or https://")
    .refine((u) => {
      try {
        const x = new URL(u);
        return !x.username && !x.password && !x.search && !x.hash;
      } catch {
        return false;
      }
    }, "No credentials, query string or fragment in the base URL: use the key and header fields"),
  model: nonBlank(200),
  label: z.string().trim().max(100).default(""),
  extraBody: jsonObjectText.default(""),
  /** Speech-to-text model on the same connection ({base}/audio/transcriptions); "" turns dictation off. */
  transcribeModel: z.string().trim().max(200).default(""),
  apiKey: z.string().max(4000).optional(),
  extraHeaders: jsonObjectText.optional(),
});
export type AiSettingsUpdate = z.infer<typeof aiSettingsUpdateSchema>;
export type AiSettingsInput = z.input<typeof aiSettingsUpdateSchema>;

/** Listing models only needs the connection, so the model may still be blank. */
export const aiModelsRequestSchema = aiSettingsUpdateSchema.extend({ model: z.string().trim().max(200).default("") });

export const AI_PROBE_KINDS = ["chat", "transcribe"] as const;
export type AiProbeKind = (typeof AI_PROBE_KINDS)[number];

/** Try one model against the (unsaved) connection: `probeModel` is what is tested, whatever `model` holds. */
export const aiProbeRequestSchema = aiModelsRequestSchema.extend({
  probeModel: nonBlank(200),
  kind: z.enum(AI_PROBE_KINDS),
});
export type AiProbeRequestInput = z.input<typeof aiProbeRequestSchema>;

/** Provider config as shown to admins: secrets are reported as present/absent only. */
export interface AiProviderView {
  baseUrl: string;
  model: string;
  label: string;
  extraBody: string;
  transcribeModel: string;
  apiKeySet: boolean;
  extraHeaderNames: string[];
}

/** Rough grouping from the model id, for the picker only; any id can still be typed in. */
export type AiModelKind = "chat" | "transcribe" | "other";

export interface AiModelInfo {
  id: string;
  kind: AiModelKind;
  ownedBy: string | null;
  /** Unix seconds, when the provider reports it. */
  created: number | null;
}

export type AiModelsResult =
  | { ok: true; models: AiModelInfo[] }
  | { ok: false; code: string; message: string };

export type AiCheck = { ok: true; ms: number; detail: string } | { ok: false; ms: number; code: string; message: string };

/**
 * What Ask needs from a chat model: a streamed reply, function tools and image input.
 * A transcription model gets one check, a short clip of silence.
 */
export type AiProbeResult =
  | { kind: "chat"; model: string; stream: AiCheck; tools: AiCheck; images: AiCheck }
  | { kind: "transcribe"; model: string; transcribe: AiCheck };

const NOT_CHAT = /embed|moderation|tts|dall-e|image|sora|realtime|live|audio|search|computer-use|davinci|babbage/i;

export function modelKind(id: string): AiModelKind {
  // Realtime/live transcription models stream over WebSockets, not /audio/transcriptions.
  if (/realtime|live/i.test(id)) return "other";
  if (/transcribe|whisper|speech-to-text|\bstt\b/i.test(id)) return "transcribe";
  if (NOT_CHAT.test(id)) return "other";
  return "chat";
}

export interface AiSettingsOut {
  /** Where the active config comes from: saved in the app, or the deployment's vars/secrets. */
  source: "db" | "env";
  active: AiProviderView;
  env: AiProviderView;
  updatedAt: string | null;
  /** Stored secrets could not be decrypted (SESSION_SECRET changed or missing); they must be entered again. */
  secretsUnreadable?: boolean;
}

export type AiTestResult =
  | { ok: true; ms: number; model: string; reply: string }
  | { ok: false; ms: number; code: string; message: string };

export interface AiPreset {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  label: string;
  extraBody: string;
  extraHeaders: string;
  /** "" when the provider has no compatible /audio/transcriptions endpoint. */
  transcribeModel: string;
  apiKeyHint: string;
  notes: string;
}

export const AI_PRESETS: AiPreset[] = [
  {
    id: "cloudflare-gateway",
    name: "Cloudflare AI Gateway (BYOK)",
    baseUrl: "https://gateway.ai.cloudflare.com/v1/<account-id>/<gateway>/compat",
    model: "openai/gpt-6-luna",
    label: "gpt-6-luna via AI Gateway",
    extraBody: '{"reasoning_effort":"none"}',
    extraHeaders: '{"cf-aig-authorization":"Bearer <AI Gateway Run token>"}',
    transcribeModel: "openai/gpt-transcribe",
    apiKeyHint: "none — provider keys live in the gateway; no Authorization header is sent",
    notes:
      "Model is {provider}/{model}. Add the provider's key under the gateway's Provider Keys and turn on Authenticated Gateway; the header carries the gateway's own token. Model lists and dictation go through the gateway's provider route ({gateway}/openai/…), which /compat does not cover.",
  },
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    label: "gpt-6-luna",
    extraBody: '{"reasoning_effort":"none"}',
    extraHeaders: "",
    transcribeModel: "gpt-transcribe",
    apiKeyHint: "OpenAI API key",
    notes: "The gpt-5.6 and gpt-6 Luna models only allow function tools on chat completions with reasoning_effort none.",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-5",
    label: "claude-sonnet-5",
    extraBody: "",
    extraHeaders: "",
    transcribeModel: "",
    apiKeyHint: "Anthropic API key",
    notes: "Anthropic's OpenAI-compatible layer. Prompt caching is not available through it.",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-5",
    label: "",
    extraBody: "",
    extraHeaders: "",
    transcribeModel: "",
    apiKeyHint: "OpenRouter API key",
    notes: "Use OpenRouter's model naming.",
  },
  {
    id: "llama-cpp",
    name: "llama.cpp / local server",
    baseUrl: "http://localhost:8080/v1",
    model: "default",
    label: "local llama.cpp",
    extraBody: '{"parallel_tool_calls":true}',
    extraHeaders: "",
    transcribeModel: "",
    apiKeyHint: "none",
    notes:
      "Run llama-server --jinja with a tool-capable chat template (--mmproj for images). The deployed Worker cannot reach a LAN host without a tunnel.",
  },
  {
    id: "custom",
    name: "Custom OpenAI-compatible",
    baseUrl: "",
    model: "",
    label: "",
    extraBody: "",
    extraHeaders: "",
    transcribeModel: "",
    apiKeyHint: "Provider API key, or none",
    notes: "Any server that implements POST {base}/chat/completions with streaming and tools.",
  },
];
