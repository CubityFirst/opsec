import { toFile } from "openai";
import { createAskClient, providerRoute } from "./client";
import { ProviderResponseError } from "./errors";
import type { AiProvider } from "./provider";

/** OpenAI refuses uploads over 25 MB; stay under it with room for the multipart envelope. */
export const TRANSCRIBE_MAX_BYTES = 24 * 1024 * 1024;
/** Whole request: the clip plus room for the multipart envelope. */
export const TRANSCRIBE_BODY_LIMIT = TRANSCRIBE_MAX_BYTES + 64 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 120_000;

/** Providers detect the container from the file name, so the upload needs the right extension. */
const EXTENSIONS: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "video/mp4": "mp4",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

/** File extension for a recording's MIME type (codec parameters ignored), or null if the provider would not take it. */
export function audioExtension(type: string): string | null {
  return EXTENSIONS[type.split(";")[0]!.trim().toLowerCase()] ?? null;
}

/**
 * Speech to text through `{base}/audio/transcriptions` on the configured connection
 * (via the provider route when the base is AI Gateway's /compat). Only the model and the
 * audio are sent: the chat extra body (reasoning settings and the like) does not apply here.
 */
export async function transcribeAudio(
  p: AiProvider,
  audio: Blob,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal; maxRetries?: number; timeoutMs?: number } = {},
): Promise<string> {
  if (!p.transcribeModel) throw new Error("Dictation is not configured: no transcription model");
  const ext = audioExtension(audio.type) ?? "webm";
  const route = providerRoute(p.baseUrl, p.transcribeModel);
  const client = createAskClient(p, opts.fetchImpl, route.baseUrl);
  const file = await toFile(audio, `dictation.${ext}`, { type: audio.type.split(";")[0] || "application/octet-stream" });
  const res = await client.audio.transcriptions.create(
    { file, model: route.model },
    { signal: opts.signal, timeout: opts.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS, ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}) },
  );
  // "" is a fine answer (silence); a missing `text` is not a transcription at all.
  if (typeof (res as { text?: unknown }).text !== "string") throw new ProviderResponseError("The provider answered without a transcript (no text field)");
  return res.text.trim();
}

/** One second of 16 kHz mono silence as a WAV file: enough to prove the endpoint, model and credentials work. */
export function silentWav(seconds = 1, rate = 16_000): Blob {
  const samples = Math.round(seconds * rate);
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (at: number, s: string) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples * 2, true);
  return new Blob([buf], { type: "audio/wav" });
}
