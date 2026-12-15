import { modelKind, type AiCheck, type AiModelInfo, type AiModelsResult, type AiProbeKind, type AiProbeResult } from "@shared/schemas/ai-settings";
import { createAskClient, extraBody, providerRoute, providerSecrets } from "./ask/client";
import { classifyAskError, redactSecrets } from "./ask/errors";
import type { AiProvider } from "./ask/provider";
import { silentWav, transcribeAudio } from "./ask/transcribe";

const LIST_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 45_000;
const MAX_MODELS = 1000;
/** 32×32 solid red PNG: the image check asks for its colour. */
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mO4IyJCU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAJ3LED19/LmKAAAAAElFTkSuQmCC";

/**
 * `GET {base}/models` on the (unsaved) connection. Ids come back in the form the model
 * setting expects, so behind AI Gateway's /compat they carry the `{provider}/` prefix.
 */
export async function listModels(p: AiProvider, fetchImpl?: typeof fetch): Promise<AiModelsResult> {
  try {
    const route = providerRoute(p.baseUrl, p.model);
    const client = createAskClient(p, fetchImpl, route.baseUrl);
    const models: AiModelInfo[] = [];
    for await (const m of client.models.list({ signal: AbortSignal.timeout(LIST_TIMEOUT_MS), maxRetries: 0 })) {
      if (typeof m.id !== "string" || !m.id) continue;
      models.push({
        id: route.prefix + m.id,
        kind: modelKind(m.id),
        ownedBy: typeof m.owned_by === "string" && m.owned_by ? m.owned_by : null,
        created: typeof m.created === "number" && m.created > 0 ? m.created : null,
      });
      if (models.length >= MAX_MODELS) break;
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, models };
  } catch (err) {
    return { ok: false, ...classifyAskError(err, providerSecrets(p)) };
  }
}

/** A check that reached the model but got the wrong kind of answer. */
class CheckFailed extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function check(secrets: readonly string[], run: () => Promise<string>): Promise<AiCheck> {
  const started = Date.now();
  try {
    const detail = await run();
    return { ok: true, ms: Date.now() - started, detail };
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof CheckFailed) return { ok: false, ms, code: err.code, message: redactSecrets(err.message, secrets) };
    return { ok: false, ms, ...classifyAskError(err, secrets) };
  }
}

const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const quoted = (s: string) => (s.trim() ? `“${clip(s.trim().replace(/\s+/g, " "))}”` : "no text");

/**
 * Exercise one model the way Ask uses it: a streamed reply, a function tool call and an
 * image, each with the connection's extra body, so a model/extra-body mismatch (say,
 * `reasoning_effort` on a model that rejects it) shows up here rather than in Ask. A
 * transcription model gets a second of silence instead. No retries: a failure is the answer.
 */
export async function probeModel(p: AiProvider, model: string, kind: AiProbeKind, fetchImpl?: typeof fetch): Promise<AiProbeResult> {
  const secrets = providerSecrets(p);
  if (kind === "transcribe") {
    const transcribe = await check(secrets, async () => {
      const text = await transcribeAudio({ ...p, transcribeModel: model }, silentWav(), { fetchImpl, maxRetries: 0, timeoutMs: PROBE_TIMEOUT_MS });
      return `Transcribed a second of silence: ${quoted(text)}`;
    });
    return { kind, model, transcribe };
  }

  const client = createAskClient(p, fetchImpl);
  const opts = () => ({ signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), maxRetries: 0 });
  const base = () => ({ max_completion_tokens: 256, ...extraBody(p), model });

  const [stream, tools, images] = await Promise.all([
    check(secrets, async () => {
      const started = Date.now();
      let first: number | null = null;
      let text = "";
      let finish: string | null = null;
      const s = await client.chat.completions.create(
        { max_completion_tokens: 64, ...extraBody(p), model, messages: [{ role: "user", content: "Reply with the single word OK." }], stream: true },
        opts(),
      );
      for await (const chunk of s) {
        const choice = chunk.choices[0];
        const delta = choice?.delta?.content ?? "";
        if (delta && first === null) first = Date.now() - started;
        text += delta;
        finish = choice?.finish_reason ?? finish;
      }
      if (!text.trim()) throw new CheckFailed("empty_reply", `The stream ended without any text${finish ? ` (finish: ${finish})` : ""}; a reasoning model may need a lower reasoning effort in the extra request fields`);
      return `${quoted(text)}${first !== null ? `, first token after ${first} ms` : ""}${finish && finish !== "stop" ? ` (finish: ${finish})` : ""}`;
    }),
    check(secrets, async () => {
      // Shaped like Ask's own request (routes through services/ask/run.ts): streamed, with
      // tool_choice and usage, so a server that only manages tools without streaming fails here.
      const s = await client.chat.completions.create(
        {
          ...base(),
          stream: true,
          stream_options: { include_usage: true },
          tool_choice: "auto",
          messages: [{ role: "user", content: "What time is it in London? Use the get_time tool." }],
          tools: [
            {
              type: "function",
              function: {
                name: "get_time",
                description: "Current local time in an IANA time zone",
                parameters: { type: "object", properties: { zone: { type: "string", description: "IANA zone, e.g. Europe/Paris" } }, required: ["zone"] },
              },
            },
          ],
        },
        opts(),
      );
      // Tool calls arrive in pieces keyed by index; rebuild the first one as Ask does.
      let text = "";
      let name = "";
      let args = "";
      let calls = 0;
      for await (const chunk of s) {
        const delta = chunk.choices[0]?.delta;
        text += delta?.content ?? "";
        for (const tc of delta?.tool_calls ?? []) {
          calls = Math.max(calls, tc.index + 1);
          if (tc.index !== 0) continue;
          name += tc.function?.name ?? "";
          args += tc.function?.arguments ?? "";
        }
      }
      if (!calls) throw new CheckFailed("no_tool_call", `Answered without calling the tool: ${quoted(text)}`);
      if (name !== "get_time") throw new CheckFailed("bad_tool_call", `Called ${clip(name, 40)}, a tool that was not offered`);
      let zone: unknown;
      try {
        zone = (JSON.parse(args) as { zone?: unknown }).zone;
      } catch {
        throw new CheckFailed("bad_tool_call", `Called get_time with arguments that are not JSON: ${clip(args, 80)}`);
      }
      if (typeof zone !== "string" || !zone.trim()) throw new CheckFailed("bad_tool_call", `Called get_time without the required zone: ${clip(args, 80)}`);
      return `Called get_time(${clip(args, 80)})`;
    }),
    check(secrets, async () => {
      const res = await client.chat.completions.create(
        {
          ...base(),
          stream: false,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What colour is this square? Answer with one word." },
                { type: "image_url", image_url: { url: `data:image/png;base64,${RED_PNG}` } },
              ],
            },
          ],
        },
        opts(),
      );
      const reply = res.choices[0]?.message?.content ?? "";
      if (!/\bred\b/i.test(reply) || /\b(?:cannot|can't|unable|not|no image)\b/i.test(reply)) throw new CheckFailed("image_ignored", `Was shown a red square and answered ${quoted(reply)}, so the image probably did not reach the model`);
      return `Saw the red square: ${quoted(reply)}`;
    }),
  ]);
  return { kind, model, stream, tools, images };
}
