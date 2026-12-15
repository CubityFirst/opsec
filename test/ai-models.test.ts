import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { AiModelsResult, AiProbeResult, AiSettingsOut } from "@shared/schemas/ai-settings";
import { modelKind } from "@shared/schemas/ai-settings";
import { api, apiAs, json } from "./helpers";

type Seen = { method: string; url: string; redirect: string | undefined; headers: Headers; body: Record<string, unknown> | null; form: FormData | null };

function installUpstream(respond: (seen: Seen) => Response | Promise<Response>): Seen[] {
  const seen: Seen[] = [];
  (globalThis as { __askFakeUpstream?: typeof fetch }).__askFakeUpstream = async (input, init) => {
    const req = new Request(input, init);
    const type = req.headers.get("content-type") ?? "";
    const s: Seen = {
      method: req.method,
      url: req.url,
      redirect: init?.redirect,
      headers: req.headers,
      body: type.includes("json") ? JSON.parse(await req.text()) : null,
      form: type.includes("multipart/form-data") ? await req.formData() : null,
    };
    seen.push(s);
    return respond(s);
  };
  return seen;
}

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const completion = (message: Record<string, unknown>, finish = "stop") =>
  jsonRes({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: null, ...message }, finish_reason: finish }] });

const sseChunk = (c: Record<string, unknown>) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", ...c })}\n\n`;
const sseResponse = (body: string) => new Response(body + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });

function sse(text: string): Response {
  return sseResponse(
    sseChunk({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
      sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
  );
}

/** A streamed tool call, its arguments split across chunks as providers send them. */
function sseToolCall(name: string, args: string): Response {
  return sseResponse(
    sseChunk({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t1", type: "function", function: { name, arguments: args.slice(0, 5) } }] }, finish_reason: null }] }) +
      sseChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] }, finish_reason: null }] }) +
      sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  );
}

/** A provider that does everything Ask needs, so each probe check can be broken one at a time. */
function capableProvider(s: Seen): Response {
  if (s.url.endsWith("/audio/transcriptions")) return jsonRes({ text: "Hello there." });
  const body = s.body!;
  if (body.tools) return sseToolCall("get_time", '{"zone":"Europe/London"}');
  if (body.stream) return sse("OK");
  return completion({ content: "Red" });
}

const CONN = { baseUrl: "https://custom.test/v1", model: "", label: "", apiKey: "sk-test" };
const GATEWAY = "https://gateway.ai.cloudflare.com/v1/acct/gw/compat";

describe("model list and probes", () => {
  afterEach(() => {
    delete (globalThis as { __askFakeUpstream?: unknown }).__askFakeUpstream;
  });

  it("groups model ids by what they are for", () => {
    expect(modelKind("gpt-6.1-luna")).toBe("chat");
    expect(modelKind("gpt-transcribe")).toBe("transcribe");
    expect(modelKind("whisper-1")).toBe("transcribe");
    expect(modelKind("gpt-live-transcribe")).toBe("other");
    expect(modelKind("text-embedding-3-large")).toBe("other");
    expect(modelKind("gpt-image-1")).toBe("other");
  });

  it("is admin-only", async () => {
    const user = { sub: "plain-user", roles: ["user"], email: "allowed@example.com", emailVerified: true };
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(CONN) };
    expect((await apiAs(user, "/api/ai/settings/models", init)).status).toBe(403);
    expect((await apiAs(user, "/api/ai/settings/probe", { ...init, body: JSON.stringify({ ...CONN, probeModel: "m", kind: "chat" }) })).status).toBe(403);
  });

  it("lists the provider's models for an unsaved connection, sorted and grouped", async () => {
    const seen = installUpstream(() =>
      jsonRes({
        object: "list",
        data: [
          { id: "whisper-1", object: "model", created: 1677532384, owned_by: "openai-internal" },
          { id: "gpt-6.1-luna", object: "model", created: 1760000000, owned_by: "system" },
          { id: "text-embedding-3-small", object: "model", created: 0, owned_by: "" },
        ],
      }),
    );
    const r = await json<AiModelsResult>("/api/ai/settings/models", { method: "POST", body: CONN });
    expect(r.status).toBe(200);
    expect(seen[0]).toMatchObject({ method: "GET", url: "https://custom.test/v1/models" });
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(r.body).toEqual({
      ok: true,
      models: [
        { id: "gpt-6.1-luna", kind: "chat", ownedBy: "system", created: 1760000000 },
        { id: "text-embedding-3-small", kind: "other", ownedBy: null, created: null },
        { id: "whisper-1", kind: "transcribe", ownedBy: "openai-internal", created: 1677532384 },
      ],
    });
  });

  it("lists through AI Gateway's provider route, since /compat has no model list, and prefixes the ids", async () => {
    const seen = installUpstream(() => jsonRes({ object: "list", data: [{ id: "gpt-transcribe", object: "model", created: 1, owned_by: "system" }] }));
    const r = await json<AiModelsResult>("/api/ai/settings/models", {
      method: "POST",
      body: { baseUrl: GATEWAY, model: "openai/gpt-6.1-luna", apiKey: "none", extraHeaders: '{"cf-aig-authorization":"Bearer gw"}' },
    });
    expect(seen[0]!.url).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/models");
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(seen[0]!.headers.get("cf-aig-authorization")).toBe("Bearer gw");
    expect(r.body).toEqual({ ok: true, models: [{ id: "openai/gpt-transcribe", kind: "transcribe", ownedBy: "system", created: 1 }] });
  });

  it("reports a provider without a model list as a result, not an error", async () => {
    installUpstream(() => jsonRes({ error: { message: "Not found" } }, 404));
    const r = await json<AiModelsResult>("/api/ai/settings/models", { method: "POST", body: CONN });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, code: "upstream" });
  });

  it("probes a chat model for streaming, tools and images with the extra body", async () => {
    const seen = installUpstream(capableProvider);
    const r = await json<AiProbeResult>("/api/ai/settings/probe", {
      method: "POST",
      body: { ...CONN, model: "configured-model", extraBody: '{"reasoning_effort":"none"}', probeModel: "candidate", kind: "chat" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      kind: "chat",
      model: "candidate",
      stream: { ok: true },
      tools: { ok: true, detail: 'Called get_time({"zone":"Europe/London"})' },
      images: { ok: true },
    });
    expect(seen).toHaveLength(3);
    for (const s of seen) {
      expect(s.url).toBe("https://custom.test/v1/chat/completions");
      expect(s.body).toMatchObject({ model: "candidate", reasoning_effort: "none" });
    }
    // The tool check asks the way Ask does: streamed, with tool_choice and usage.
    expect(seen.find((s) => s.body!.tools)!.body).toMatchObject({ stream: true, tool_choice: "auto", stream_options: { include_usage: true } });
    const image = seen.find((s) => Array.isArray((s.body!.messages as { content: unknown }[])[0]!.content))!;
    expect(JSON.stringify(image.body)).toContain("data:image/png;base64,");
  });

  it("marks each missing capability on its own", async () => {
    installUpstream((s) => {
      if (s.body!.tools) return sse("It is noon.");
      if (s.body!.stream) return sse("OK");
      return jsonRes({ error: { message: "This model does not support image input" } }, 400);
    });
    const r = await json<AiProbeResult>("/api/ai/settings/probe", { method: "POST", body: { ...CONN, probeModel: "text-only", kind: "chat" } });
    expect(r.body).toMatchObject({ stream: { ok: true }, tools: { ok: false, code: "no_tool_call" }, images: { ok: false, code: "upstream" } });
    expect(JSON.stringify(r.body)).toContain("does not support image input");
  });

  it("fails the tool check on a server that cannot stream tool calls", async () => {
    installUpstream((s) => (s.body!.tools && s.body!.stream ? jsonRes({ error: { message: "Streaming is not supported with tools" } }, 400) : capableProvider(s)));
    const r = await json<AiProbeResult>("/api/ai/settings/probe", { method: "POST", body: { ...CONN, probeModel: "no-stream-tools", kind: "chat" } });
    expect(r.body).toMatchObject({ stream: { ok: true }, tools: { ok: false, code: "upstream" }, images: { ok: true } });
  });

  it("does not count an empty reply, a made-up tool or a refusal as a pass", async () => {
    installUpstream((s) => {
      if (s.body!.tools) return sseToolCall("run_shell", "{}");
      if (s.body!.stream) return sse("");
      return completion({ content: "I cannot tell whether it is red or blue." });
    });
    const r = await json<AiProbeResult>("/api/ai/settings/probe", { method: "POST", body: { ...CONN, probeModel: "flaky", kind: "chat" } });
    expect(r.body).toMatchObject({ stream: { ok: false, code: "empty_reply" }, tools: { ok: false, code: "bad_tool_call" }, images: { ok: false, code: "image_ignored" } });
  });

  it("never follows a redirect, so the key and headers stay with the configured origin", async () => {
    const seen = installUpstream(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/v1/models" } }));
    const r = await json<AiModelsResult>("/api/ai/settings/models", { method: "POST", body: { ...CONN, extraHeaders: '{"x-gw":"Bearer gateway-token-123"}' } });
    expect(r.body).toMatchObject({ ok: false });
    expect(seen.map((x) => x.url)).toEqual(["https://custom.test/v1/models"]);
    expect(seen[0]!.redirect).toBe("manual");
  });

  it("redacts credentials a provider echoes back in an error", async () => {
    installUpstream(() => jsonRes({ error: { message: "Bad key sk-echoed-secret-42 and header Bearer gateway-token-123" } }, 401));
    const body = { ...CONN, apiKey: "sk-echoed-secret-42", extraHeaders: '{"cf-aig-authorization":"Bearer gateway-token-123"}' };
    const list = await json<AiModelsResult>("/api/ai/settings/models", { method: "POST", body });
    const probe = await json<AiProbeResult>("/api/ai/settings/probe", { method: "POST", body: { ...body, probeModel: "m", kind: "chat" } });
    for (const out of [JSON.stringify(list.body), JSON.stringify(probe.body)]) {
      expect(out).toContain("[redacted]");
      expect(out).not.toContain("sk-echoed-secret-42");
      expect(out).not.toContain("gateway-token-123");
    }
  });

  it("refuses a gateway provider name that would change the path", async () => {
    const seen = installUpstream(capableProvider);
    const r = await json<AiModelsResult>("/api/ai/settings/models", { method: "POST", body: { baseUrl: GATEWAY, model: "../acct2/gw2/openai/x", apiKey: "none" } });
    expect(r.body).toMatchObject({ ok: false, code: "not_configured" });
    expect(seen).toHaveLength(0);
  });

  it("rejects credentials, query strings and fragments in the base URL", async () => {
    for (const baseUrl of ["https://user:pw@custom.test/v1", "https://custom.test/v1?x=1", "https://custom.test/v1#a"]) {
      expect((await json("/api/ai/settings/models", { method: "POST", body: { ...CONN, baseUrl } })).status).toBe(400);
    }
  });

  it("keeps stored gateway credentials to their own gateway on the shared AI Gateway host", async () => {
    await json("/api/ai/settings", {
      method: "PUT",
      body: { baseUrl: GATEWAY, model: "openai/gpt-6.1-luna", apiKey: "none", extraHeaders: '{"cf-aig-authorization":"Bearer stored-gw-token"}' },
    });
    const seen = installUpstream(() => jsonRes({ object: "list", data: [] }));
    // Same gateway: the stored header goes along.
    await json("/api/ai/settings/models", { method: "POST", body: { baseUrl: GATEWAY, model: "openai/x" } });
    // Someone else's gateway on the same origin: it must not.
    await json("/api/ai/settings/models", { method: "POST", body: { baseUrl: "https://gateway.ai.cloudflare.com/v1/other/theirs/compat", model: "openai/x" } });
    expect(seen.map((x) => x.headers.get("cf-aig-authorization"))).toEqual(["Bearer stored-gw-token", null]);
    await json("/api/ai/settings", { method: "DELETE" });
  });

  it("redacts short keys, and keys that straddle the message length limit", async () => {
    installUpstream(() => jsonRes({ error: { message: `${"x".repeat(270)} key k7short and then sk-straddling-the-cut-0123456789` } }, 401));
    for (const apiKey of ["k7short", "sk-straddling-the-cut-0123456789"]) {
      const r = await json<AiModelsResult>("/api/ai/settings/models", { method: "POST", body: { ...CONN, apiKey } });
      const out = JSON.stringify(r.body);
      expect(out).not.toContain(apiKey);
      expect(out).not.toContain(apiKey.slice(0, 8));
    }
  });

  it("probes a transcription model with a short WAV and no chat extras", async () => {
    const seen = installUpstream(capableProvider);
    const r = await json<AiProbeResult>("/api/ai/settings/probe", {
      method: "POST",
      body: { ...CONN, extraBody: '{"reasoning_effort":"none"}', probeModel: "gpt-transcribe", kind: "transcribe" },
    });
    expect(r.body).toMatchObject({ kind: "transcribe", model: "gpt-transcribe", transcribe: { ok: true } });
    expect(seen[0]!.url).toBe("https://custom.test/v1/audio/transcriptions");
    expect(seen[0]!.form!.get("model")).toBe("gpt-transcribe");
    expect(seen[0]!.form!.get("reasoning_effort")).toBeNull();
    const file = seen[0]!.form!.get("file") as File;
    expect(file.name).toBe("dictation.wav");
    expect(file.size).toBe(44 + 32_000);
  });
});

describe("dictation", () => {
  afterEach(() => {
    delete (globalThis as { __askFakeUpstream?: unknown }).__askFakeUpstream;
  });

  const upload = (audio: Blob | string | null, as?: Parameters<typeof apiAs>[0]) => {
    const form = new FormData();
    if (audio !== null) form.append("audio", audio as Blob);
    const init = { method: "POST", body: form };
    return as ? apiAs(as, "/api/ask/transcribe", init) : api("/api/ask/transcribe", init);
  };
  const clip = (type = "audio/webm;codecs=opus") => new Blob([new Uint8Array([26, 69, 223, 163, 1, 2, 3])], { type });

  it("sends the recording to the transcription model and returns the text", async () => {
    const seen = installUpstream(capableProvider);
    // Any signed-in user may dictate, not only admins.
    const r = await upload(clip(), { sub: "dictating-user", roles: ["user"], email: "allowed@example.com", emailVerified: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ text: "Hello there." });
    expect(seen[0]!.url).toBe("https://ai.test/v1/audio/transcriptions");
    expect(seen[0]!.headers.get("x-test-header")).toBe("yes");
    expect(seen[0]!.form!.get("model")).toBe("test-transcribe");
    expect((seen[0]!.form!.get("file") as File).name).toBe("dictation.webm");
    expect(seen[0]!.form!.get("parallel_tool_calls")).toBeNull();
  });

  it("rejects what the provider would not take", async () => {
    installUpstream(capableProvider);
    expect((await upload(null)).status).toBe(400);
    expect((await upload("not a file")).status).toBe(400);
    expect((await upload(clip("video/quicktime"))).status).toBe(400);
    expect((await upload(new Blob([], { type: "audio/webm" }))).status).toBe(400);
    expect((await api("/api/ask/transcribe", { method: "POST", anonymous: true, body: new FormData() })).status).toBe(401);
  });

  it("takes recordings over the 1 MB JSON body limit", async () => {
    const seen = installUpstream(capableProvider);
    const big = new Blob([new Uint8Array(3 * 1024 * 1024)], { type: "audio/webm" });
    const r = await upload(big);
    expect(r.status).toBe(200);
    expect((seen[0]!.form!.get("file") as File).size).toBe(3 * 1024 * 1024);
  });

  it("refuses a declared body over the dictation limit before reading it", async () => {
    const seen = installUpstream(capableProvider);
    const r = await upload(new Blob([new Uint8Array(25 * 1024 * 1024)], { type: "audio/webm" }));
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain("24 MB");
    expect(seen).toHaveLength(0);
  });

  it("cuts off an oversized body that has no Content-Length before parsing it", async () => {
    installUpstream(capableProvider);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent++ >= 30) ctrl.close();
        else ctrl.enqueue(chunk);
      },
    });
    const r = await api("/api/ask/transcribe", { method: "POST", body: stream, headers: { "content-type": "multipart/form-data; boundary=x" } });
    expect(r.status).toBe(413);
  });

  it("treats a 200 without a transcript as a failure, not as silence", async () => {
    installUpstream(() => jsonRes({}));
    const r = await upload(clip());
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain("without a transcript");
    const probe = await json<AiProbeResult>("/api/ai/settings/probe", { method: "POST", body: { ...CONN, probeModel: "gpt-transcribe", kind: "transcribe" } });
    expect(probe.body).toMatchObject({ transcribe: { ok: false, code: "bad_response" } });
  });

  it("passes provider failures on as 502 with the provider's message", async () => {
    installUpstream(() => jsonRes({ error: { message: "Audio file might be corrupted or unsupported" } }, 400));
    const r = await upload(clip());
    expect(r.status).toBe(502);
    const body = (await r.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("transcribe_unavailable");
    expect(body.error.message).toContain("corrupted or unsupported");
  });

  it("is off when the saved settings have no transcription model, and old rows fall back to the deployment's", async () => {
    await json<AiSettingsOut>("/api/ai/settings", { method: "PUT", body: { baseUrl: "https://custom.test/v1", model: "m" } });
    expect((await upload(clip())).status).toBe(503);

    // A row saved before the setting existed has no transcribeModel at all.
    await env.DB.prepare("update app_settings set value = json_remove(value, '$.transcribeModel') where key = 'ai_provider'").run();
    const s = await json<AiSettingsOut>("/api/ai/settings");
    expect(s.body.active.transcribeModel).toBe("test-transcribe");
    expect((await json("/api/ask/config")).body).toMatchObject({ transcribe: true });

    const saved = await json<AiSettingsOut>("/api/ai/settings", { method: "PUT", body: { baseUrl: GATEWAY, model: "openai/gpt-6.1-luna", transcribeModel: "openai/gpt-transcribe" } });
    expect(saved.body.active.transcribeModel).toBe("openai/gpt-transcribe");
    const seen = installUpstream(capableProvider);
    expect((await upload(clip("audio/mp4"))).status).toBe(200);
    expect(seen[0]!.url).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/audio/transcriptions");
    expect(seen[0]!.form!.get("model")).toBe("gpt-transcribe");
    expect((seen[0]!.form!.get("file") as File).name).toBe("dictation.mp4");
    await json("/api/ai/settings", { method: "DELETE" });
  });
});
