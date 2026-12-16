/**
 * The agent's voice calls from the chat (voiceCall, docs/chat-voice.md): on / off, the ElevenLabs
 * voice and model, the language, how long a silence ends what you say, and a faster engine for the
 * spoken turns. Saved to the agent's draft like the rest of the page (PATCH /agents/:name).
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2, Phone } from "lucide-react";
import { toast } from "sonner";
import { useAgents, useVoices } from "@polpo-ai/react";
import type { AgentVoiceCall } from "@polpo-ai/react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SectionHeader } from "@/components/shared/section-header";
import { SPEECH_MODELS } from "@/lib/speech-models";
import { useAgentDetail } from "./agent-detail-context";

interface Draft { enabled: boolean; voiceId: string; language: string; ttsModel: string; silenceSecs: string; model: string; effort: string; profile: string }

const selectClass = "h-8 rounded-md border border-input bg-background px-2 text-xs";
const EFFORTS = ["minimal", "low", "medium", "high"] as const;

function draftOf(c: AgentVoiceCall | undefined): Draft {
  const e = c?.engine;
  const sel = typeof e === "string" ? { profile: e } : e ?? {};
  return {
    enabled: !!c?.enabled,
    voiceId: c?.voiceId ?? "",
    language: c?.language ?? "",
    ttsModel: c?.ttsModel ?? "",
    silenceSecs: c?.silenceSecs !== undefined ? String(c.silenceSecs) : "",
    model: (sel as { model?: string }).model ?? "",
    effort: String((sel as { params?: Record<string, unknown> }).params?.effort ?? ""),
    profile: (sel as { profile?: string }).profile ?? "",
  };
}

/** The voiceCall to save, or an error. */
export function voiceCallOf(d: Draft): { value: AgentVoiceCall | null } | { error: string } {
  if (!d.enabled && !d.voiceId && !d.language && !d.ttsModel && !d.silenceSecs && !d.model && !d.effort && !d.profile) return { value: null };
  const silence = d.silenceSecs.trim() ? Number(d.silenceSecs) : undefined;
  if (silence !== undefined && !(silence >= 0.3 && silence <= 3)) return { error: "End of turn: 0.3 to 3 seconds" };
  if (d.voiceId.trim() && !/^[A-Za-z0-9_-]{2,64}$/.test(d.voiceId.trim())) return { error: "The voice: an ElevenLabs voice id" };
  if (d.language.trim() && !/^[a-z]{2,3}$/.test(d.language.trim())) return { error: "The language: an ISO code, e.g. it" };
  const engine = d.profile || d.model.trim() || d.effort
    ? { ...(d.profile ? { profile: d.profile } : {}), ...(d.model.trim() ? { model: d.model.trim() } : {}), ...(d.effort ? { params: { effort: d.effort as "minimal" } } : {}) }
    : undefined;
  return {
    value: {
      enabled: d.enabled,
      ...(d.voiceId.trim() ? { voiceId: d.voiceId.trim() } : {}),
      ...(d.language.trim() ? { language: d.language.trim() } : {}),
      ...(d.ttsModel ? { ttsModel: d.ttsModel } : {}),
      ...(silence !== undefined ? { silenceSecs: silence } : {}),
      ...(engine ? { engine } : {}),
    },
  };
}

export function AgentVoiceCallSection() {
  const { state: { agent }, actions: { refetch }, meta: { agentName } } = useAgentDetail();
  const { updateAgent } = useAgents();
  const call = (agent as typeof agent & { voiceCall?: AgentVoiceCall }).voiceCall;
  const stored = useMemo(() => draftOf(call), [call]);
  const [draft, setDraft] = useState<Draft>(stored);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setDraft(stored); }, [stored]);
  const { voices } = useVoices(agentName);
  const eleven = (voices?.voices ?? []).filter((v) => v.provider === "elevenlabs");
  const result = voiceCallOf(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(stored);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const save = async () => {
    if ("error" in result) return;
    setSaving(true);
    try {
      await updateAgent(agentName, { voiceCall: result.value } as Parameters<typeof updateAgent>[1]);
      await refetch();
      toast.success("Voice calls saved");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="agent-voice-call">
      <SectionHeader title="Voice calls" icon={Phone} />
      <Card className="py-0 gap-0">
        <CardContent className="pt-3 pb-3 space-y-3 text-xs">
          <label className="flex items-center justify-between gap-2">
            <span>Talk with it live from the chat (the call button)</span>
            <input type="checkbox" aria-label="Voice calls" data-testid="agent-voice-call-enabled" checked={draft.enabled}
              onChange={(e) => set({ enabled: e.target.checked })} />
          </label>
          {draft.enabled && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Voice (ElevenLabs)</span>
                <div className="flex gap-1.5">
                  <select aria-label="Call voice" className={`${selectClass} max-w-56`} value={eleven.some((v) => v.id === draft.voiceId) ? draft.voiceId : ""}
                    onChange={(e) => set({ voiceId: e.target.value })} data-testid="agent-voice-call-voice">
                    <option value="">Its voice (or ElevenLabs' default)</option>
                    {eleven.map((v) => <option key={v.id} value={v.id}>{v.name}{v.language ? ` · ${v.language}` : ""}</option>)}
                  </select>
                  <Input aria-label="Call voice id" className="h-8 w-40 text-xs" placeholder="or a voice id" value={draft.voiceId}
                    onChange={(e) => set({ voiceId: e.target.value })} />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Speech model · language</span>
                <div className="flex gap-1.5">
                  <select aria-label="Call speech model" className={selectClass} value={draft.ttsModel} onChange={(e) => set({ ttsModel: e.target.value })}>
                    <option value="">Flash v2.5 (fastest, default)</option>
                    {SPEECH_MODELS.elevenlabs.filter(([id]) => id !== "eleven_flash_v2_5").map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                  <Input aria-label="Call language" className="h-8 w-16 text-xs" placeholder="it" value={draft.language}
                    onChange={(e) => set({ language: e.target.value })} />
                </div>
              </div>
              <label className="flex flex-wrap items-center justify-between gap-2">
                <span>End of your turn after a silence of (seconds)</span>
                <Input aria-label="End of turn" className="h-8 w-20 text-xs" placeholder="0.6" inputMode="decimal" value={draft.silenceSecs}
                  onChange={(e) => set({ silenceSecs: e.target.value })} data-testid="agent-voice-call-silence" />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Engine of spoken turns</span>
                <div className="flex gap-1.5">
                  <Input aria-label="Call model" className="h-8 w-56 font-mono text-xs" placeholder="its own (e.g. openai-codex:gpt-6-luna)" value={draft.model}
                    onChange={(e) => set({ model: e.target.value })} data-testid="agent-voice-call-model" />
                  <select aria-label="Call effort" className={selectClass} value={draft.effort} onChange={(e) => set({ effort: e.target.value })}>
                    <option value="">Its effort</option>
                    {EFFORTS.map((e) => <option key={e} value={e}>{e}</option>)}
                  </select>
                </div>
              </div>
              {draft.profile && <p className="text-caption text-muted-foreground">Engine profile: {draft.profile} (change it from the API or MCP).</p>}
              <p className="text-caption text-muted-foreground">
                Your browser hears and speaks with ElevenLabs (the key stays on this server: the agent's vault, service elevenlabs, field key);
                each turn is a turn of the chat, with its tools and memory. A faster model answers sooner; it must run on Polpo's engine.
              </p>
            </>
          )}
          {"error" in result && <p className="text-caption text-destructive">{result.error}</p>}
          <div className="flex justify-end">
            <Button size="sm" className="h-8 text-xs" disabled={!dirty || "error" in result || saving} onClick={() => void save()} data-testid="agent-voice-call-save">
              {saving && <Loader2 className="mr-1 h-3 w-3 animate-spin" />} Save
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
