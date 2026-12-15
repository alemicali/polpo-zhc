/**
 * Voices an agent can speak with (GET /voices?agent=…&provider=…&language=…) and a sample in one
 * (POST /voices/preview): its own vault's keys (openai, elevenlabs), then the server's environment.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { ResolvedVault } from "../../vault/index.js";
import { listSpeechVoices, previewSpeechVoice } from "../../tools/speech-voices.js";

export interface VoicesRoutesDeps {
  /** The agent's vault (undefined: no such agent). */
  agentVault: (agent: string) => Promise<ResolvedVault | undefined>;
}

const Provider = z.enum(["openai", "elevenlabs", "edge"]);
const PreviewSchema = z.object({
  agent: z.string().min(1).optional(),
  provider: Provider,
  voice: z.string().regex(/^[A-Za-z0-9_-]{2,64}$/),
  text: z.string().max(300).optional(),
  language: z.string().max(16).optional(),
  model: z.string().regex(/^[A-Za-z0-9._-]{2,64}$/).optional(),
}).strict();

export function voicesRoutes(getDeps: () => VoicesRoutesDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const fail = (c: any, status: number, error: string) => c.json({ ok: false, error }, status);
  const vaultOf = async (agent: string | undefined) => {
    if (!agent) return { vault: undefined };
    const vault = await getDeps().agentVault(agent);
    return vault ? { vault } : { missing: true as const };
  };

  app.get("/", async (c) => {
    const provider = c.req.query("provider");
    if (provider && !Provider.safeParse(provider).success) return fail(c, 400, "provider: openai, elevenlabs or edge");
    const v = await vaultOf(c.req.query("agent"));
    if ("missing" in v) return fail(c, 404, "Agent not found");
    const language = c.req.query("language");
    const data = await listSpeechVoices(v.vault, { ...(provider ? { provider: provider as z.infer<typeof Provider> } : {}), ...(language ? { language } : {}) });
    return c.json({ ok: true, data });
  });

  app.post("/preview", async (c) => {
    const parsed = PreviewSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, parsed.error.issues[0]?.message ?? "Invalid request");
    const b = parsed.data;
    const v = await vaultOf(b.agent);
    if ("missing" in v) return fail(c, 404, "Agent not found");
    try {
      const r = await previewSpeechVoice(v.vault, { provider: b.provider, voice: b.voice, ...(b.text ? { text: b.text } : {}), ...(b.language ? { language: b.language } : {}), ...(b.model ? { model: b.model } : {}) });
      return c.json({ ok: true, data: { provider: r.provider, mimeType: r.mimeType, audio: r.data.toString("base64") } });
    } catch (err) {
      return fail(c, 400, err instanceof Error ? err.message : String(err));
    }
  });

  return app;
}
