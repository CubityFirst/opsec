import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { aiModelsRequestSchema, aiProbeRequestSchema, aiSettingsUpdateSchema } from "@shared/schemas/ai-settings";
import type { AppEnv } from "../env";
import { validationHook } from "../lib/errors";
import { requireAdmin } from "../middleware/auth";
import { listModels, probeModel } from "../services/ai-models";
import { clearProvider, mergeProvider, saveProvider, settingsOut, testProvider } from "../services/ai-settings";
import { testFetch } from "../services/ask/provider";

/** Admin-only provider settings for Ask. Secrets are write-only: responses report presence, never values. */
const app = new Hono<AppEnv>();

app.get("/ai/settings", requireAdmin, async (c) => c.json(await settingsOut(c.get("db"), c.env)));

app.put("/ai/settings", requireAdmin, zValidator("json", aiSettingsUpdateSchema, validationHook), async (c) => {
  const db = c.get("db");
  await saveProvider(db, c.env, c.req.valid("json"));
  return c.json(await settingsOut(db, c.env));
});

app.delete("/ai/settings", requireAdmin, async (c) => {
  const db = c.get("db");
  await clearProvider(db);
  return c.json(await settingsOut(db, c.env));
});

/** Try the submitted (unsaved) settings; omitted secrets fall back to the active ones. */
app.post("/ai/settings/test", requireAdmin, zValidator("json", aiSettingsUpdateSchema, validationHook), async (c) => {
  const provider = await mergeProvider(c.get("db"), c.env, c.req.valid("json"));
  return c.json(await testProvider(provider, testFetch(c.env)));
});

/** The provider's model list for the picker, using the submitted connection like /test does. */
app.post("/ai/settings/models", requireAdmin, zValidator("json", aiModelsRequestSchema, validationHook), async (c) => {
  const provider = await mergeProvider(c.get("db"), c.env, c.req.valid("json"));
  return c.json(await listModels(provider, testFetch(c.env)));
});

/** Check one model for what Ask needs (streaming, tools, images) or, for speech-to-text, a transcription. The browser runs several side by side. */
app.post("/ai/settings/probe", requireAdmin, zValidator("json", aiProbeRequestSchema, validationHook), async (c) => {
  const input = c.req.valid("json");
  const provider = await mergeProvider(c.get("db"), c.env, input);
  return c.json(await probeModel(provider, input.probeModel, input.kind, testFetch(c.env)));
});

export default app;
