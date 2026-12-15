/**
 * The agent's voice and images: voice replies in Telegram / WhatsApp chats (off, to a voice message,
 * always), its voice (male / female, or a provider's voice name) and its image model
 * ("gateway:provider/model"; "codex-cli:gpt-image" is the ChatGPT subscription). Saved to the
 * agent's draft like the rest of the page (PATCH /agents/:name).
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2, Mic } from "lucide-react";
import { toast } from "sonner";
import { useAgents } from "@polpo-ai/react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SectionHeader } from "@/components/shared/section-header";
import { useAgentDetail } from "./agent-detail-context";

type Mode = "off" | "voice" | "always";
type Gender = "" | "male" | "female";
interface Draft { mode: Mode; gender: Gender; name: string; imageModel: string }

const selectClass = "h-8 rounded-md border border-input bg-background px-2 text-xs";
const CHATGPT_IMAGE_MODEL = "codex-cli:gpt-image";

export function AgentVoiceImagesSection() {
  const { state: { agent }, actions: { refetch }, meta: { agentName } } = useAgentDetail();
  const { updateAgent } = useAgents();
  const a = agent as typeof agent & { voiceReplies?: Mode; voice?: { gender?: "male" | "female"; name?: string }; imageModel?: string };
  const stored: Draft = useMemo(() => ({
    mode: a.voiceReplies ?? "off", gender: a.voice?.gender ?? "", name: a.voice?.name ?? "", imageModel: a.imageModel ?? "",
  }), [a.voiceReplies, a.voice?.gender, a.voice?.name, a.imageModel]);
  const [draft, setDraft] = useState<Draft>(stored);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setDraft(stored); }, [stored]);

  const nameOk = !draft.name.trim() || /^[A-Za-z0-9_-]{2,64}$/.test(draft.name.trim());
  const dirty = JSON.stringify(draft) !== JSON.stringify(stored);

  const save = async () => {
    setSaving(true);
    try {
      const voice = draft.gender || draft.name.trim() ? { ...(draft.gender ? { gender: draft.gender } : {}), ...(draft.name.trim() ? { name: draft.name.trim() } : {}) } : null;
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
          <p className="text-caption text-muted-foreground">A voice name is the provider's own: OpenAI (onyx, nova, alloy…), ElevenLabs (a voice id) or Edge (it-IT-DiegoNeural…).</p>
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
