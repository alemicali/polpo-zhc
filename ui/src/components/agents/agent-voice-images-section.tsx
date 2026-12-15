/**
 * The agent's voice and images: voice replies in Telegram / WhatsApp chats (off, to a voice message,
 * always), its voice (male / female, or a provider's voice name) and its image model
 * ("gateway:provider/model"; "codex-cli:gpt-image" is the ChatGPT subscription). Saved to the
 * agent's draft like the rest of the page (PATCH /agents/:name).
 */
import { SPEECH_MODELS } from "@/lib/speech-models";
import { useEffect, useMemo, useState } from "react";
import { Loader2, Mic, Play } from "lucide-react";
import { toast } from "sonner";
import { useAgents, useVoices } from "@polpo-ai/react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SectionHeader } from "@/components/shared/section-header";
import { useAgentDetail } from "./agent-detail-context";

type Mode = "off" | "voice" | "always";
type Gender = "" | "male" | "female";
type Provider = "" | "openai" | "elevenlabs" | "edge";
interface Draft { mode: Mode; gender: Gender; name: string; provider: Provider; model: string; imageModel: string }

const selectClass = "h-8 rounded-md border border-input bg-background px-2 text-xs";
const CHATGPT_IMAGE_MODEL = "codex-cli:gpt-image";

export function AgentVoiceImagesSection() {
  const { state: { agent }, actions: { refetch }, meta: { agentName } } = useAgentDetail();
  const { updateAgent } = useAgents();
  const a = agent as typeof agent & { voiceReplies?: Mode; voice?: { gender?: "male" | "female"; name?: string; provider?: Provider; model?: string }; imageModel?: string };
  const stored: Draft = useMemo(() => ({
    mode: a.voiceReplies ?? "off", gender: a.voice?.gender ?? "", name: a.voice?.name ?? "", provider: a.voice?.provider ?? "", model: a.voice?.model ?? "", imageModel: a.imageModel ?? "",
  }), [a.voiceReplies, a.voice?.gender, a.voice?.name, a.voice?.provider, a.voice?.model, a.imageModel]);
  const [draft, setDraft] = useState<Draft>(stored);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setDraft(stored); }, [stored]);

  // the voices of the services available for this agent (Italian first: the instances speak it)
  const { voices, isLoading: voicesLoading, preview } = useVoices(agentName);
  const [playing, setPlaying] = useState<string | null>(null);
  const listed = voices?.voices ?? [];
  const pickedKey = draft.name ? `${draft.provider || listed.find((v) => v.id === draft.name)?.provider || ""}:${draft.name}` : "";
  // the model belongs to the first service: the chosen one, else the picked voice's
  const firstService = draft.provider || pickedKey.split(":")[0] || "";
  const modelService = firstService === "elevenlabs" || firstService === "openai" ? firstService : undefined;
  const play = async () => {
    // a listed voice, or one typed by id (a Voice Library voice) with its service chosen
    const v: { provider: "openai" | "elevenlabs" | "edge"; id: string; previewUrl?: string } | undefined = listed.find((x) => `${x.provider}:${x.id}` === pickedKey)
      ?? (draft.name.trim() && draft.provider ? { provider: draft.provider, id: draft.name.trim() } : undefined);
    if (!v) return;
    setPlaying(pickedKey);
    try {
      // with a model chosen the sample is spoken with it (the service's ready preview uses another)
      const withModel = v.provider === modelService && !!draft.model;
      const src = (!withModel ? v.previewUrl : undefined) ?? await preview(v.provider, v.id, undefined, v.provider === modelService ? draft.model || undefined : undefined).then((p) => `data:${p.mimeType};base64,${p.audio}`);
      const audio = new Audio(src);
      audio.onended = () => setPlaying(null);
      await audio.play();
    } catch (e) {
      setPlaying(null);
      toast.error((e as Error).message);
    }
  };

  const nameOk = !draft.name.trim() || /^[A-Za-z0-9_-]{2,64}$/.test(draft.name.trim());
  const dirty = JSON.stringify(draft) !== JSON.stringify(stored);

  const save = async () => {
    setSaving(true);
    try {
      const voice = draft.gender || draft.name.trim() || draft.provider
        ? { ...(draft.gender ? { gender: draft.gender } : {}), ...(draft.name.trim() ? { name: draft.name.trim() } : {}), ...(draft.provider ? { provider: draft.provider } : {}), ...(draft.model && modelService ? { model: draft.model } : {}) }
        : null;
      await updateAgent(agentName, { voiceReplies: draft.mode, voice, imageModel: draft.imageModel.trim() || null } as Parameters<typeof updateAgent>[1]);
      await refetch();
      toast.success("Voice and images saved");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="agent-voice-images">
      <SectionHeader title="Voice and images" icon={Mic} />
      <Card className="py-0 gap-0">
        <CardContent className="pt-3 pb-3 space-y-3 text-xs">
          <label className="flex flex-wrap items-center justify-between gap-2">
            <span>Voice replies in Telegram and WhatsApp chats</span>
            <select aria-label="Voice replies" className={selectClass} value={draft.mode} data-testid="agent-voice-mode"
              onChange={(e) => setDraft((d) => ({ ...d, mode: e.target.value as Mode }))}>
              <option value="off">Off</option>
              <option value="voice">To a voice message</option>
              <option value="always">Always</option>
            </select>
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>Its voice</span>
            <div className="flex gap-1.5">
              <select aria-label="Voice" className={selectClass} value={draft.gender} data-testid="agent-voice-gender"
                onChange={(e) => setDraft((d) => ({ ...d, gender: e.target.value as Gender }))}>
                <option value="">Default</option>
                <option value="male">Male</option>
                <option value="female">Female</option>
              </select>
              <Input aria-label="Voice name" className="h-8 w-40 text-xs" placeholder="or a voice name" value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>Pick a voice</span>
            <div className="flex gap-1.5">
              <select aria-label="Pick a voice" className={`${selectClass} max-w-64`} value={pickedKey} data-testid="agent-voice-pick" disabled={voicesLoading}
                onChange={(e) => {
                  const v = listed.find((x) => `${x.provider}:${x.id}` === e.target.value);
                  setDraft((d) => (v
                    ? { ...d, name: v.id, provider: v.provider, gender: v.gender === "male" || v.gender === "female" ? v.gender : d.gender }
                    : { ...d, name: "", provider: "" }));
                }}>
                <option value="">{voicesLoading ? "Loading voices…" : "By gender only"}</option>
                {(["elevenlabs", "openai", "edge"] as const).filter((p) => listed.some((v) => v.provider === p)).map((p) => (
                  <optgroup key={p} label={p === "elevenlabs" ? "ElevenLabs" : p === "openai" ? "OpenAI" : "Edge (free)"}>
                    {listed.filter((v) => v.provider === p).map((v) => (
                      <option key={`${p}:${v.id}`} value={`${p}:${v.id}`}>
                        {v.name}{v.gender ? ` · ${v.gender}` : ""}{v.language ? ` · ${v.language}` : ""}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <Button type="button" size="sm" variant="outline" className="h-8 text-xs" aria-label="Listen" disabled={!pickedKey || !!playing || !(listed.some((x) => `${x.provider}:${x.id}` === pickedKey) || (draft.name.trim() && draft.provider))}
                onClick={() => void play()} data-testid="agent-voice-play">
                {playing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
              </Button>
            </div>
          </div>
          {voices && !voices.providers.elevenlabs && (
            <p className="text-caption text-muted-foreground" data-testid="agent-voice-no-elevenlabs">
              ElevenLabs voices appear here once its key is in this agent's vault (service elevenlabs, field key).
            </p>
          )}
          {voices?.errors?.map((e) => <p key={e} className="text-caption text-warning">{e}</p>)}
          <label className="flex flex-wrap items-center justify-between gap-2">
            <span>Speech service</span>
            <select aria-label="Speech service" className={selectClass} value={draft.provider} data-testid="agent-voice-provider"
              onChange={(e) => setDraft((d) => ({ ...d, provider: e.target.value as Provider }))}>
              <option value="">Automatic</option>
              <option value="elevenlabs">ElevenLabs</option>
              <option value="openai">OpenAI</option>
              <option value="edge">Edge (free)</option>
            </select>
          </label>
          {modelService && (
            <label className="flex flex-wrap items-center justify-between gap-2">
              <span>Model</span>
              <select aria-label="Speech model" className={selectClass} value={draft.model} data-testid="agent-voice-model"
                onChange={(e) => setDraft((d) => ({ ...d, model: e.target.value }))}>
                <option value="">Default</option>
                {SPEECH_MODELS[modelService].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                {draft.model && !SPEECH_MODELS[modelService].some(([id]) => id === draft.model) && <option value={draft.model}>{draft.model}</option>}
              </select>
            </label>
          )}
          <p className="text-caption text-muted-foreground">
            A voice name is the service's own: OpenAI (onyx, nova, alloy…), ElevenLabs (a voice id, from its Voice Library) or Edge (it-IT-DiegoNeural…).
            A service is used only when its key is set (the agent's vault: openai or elevenlabs, field key); Edge needs none.
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>Image model</span>
            <div className="flex gap-1.5">
              <Input aria-label="Image model" className="h-8 w-56 font-mono text-xs" placeholder="Settings → Media" value={draft.imageModel} data-testid="agent-image-model"
                onChange={(e) => setDraft((d) => ({ ...d, imageModel: e.target.value }))} />
              <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={() => setDraft((d) => ({ ...d, imageModel: CHATGPT_IMAGE_MODEL }))}>
                ChatGPT plan
              </Button>
            </div>
          </div>
          <p className="text-caption text-muted-foreground">
            The model its images are made with: "gateway:provider/model", or {CHATGPT_IMAGE_MODEL} for the ChatGPT subscription signed in on this server (Codex).
            On WhatsApp chats answered by its endpoint it sends the images it makes.
          </p>
          {!nameOk && <p className="text-caption text-destructive">The voice name: letters, digits, - and _.</p>}
          <div className="flex justify-end">
            <Button size="sm" className="h-8 text-xs" disabled={!dirty || !nameOk || saving} onClick={() => void save()} data-testid="agent-voice-save">
              {saving && <Loader2 className="mr-1 h-3 w-3 animate-spin" />} Save
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
