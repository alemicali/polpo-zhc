/**
 * The agent's engine editor, profile-first (docs/engine-profiles.md). An agent runs on an engine
 * profile (Settings → Engines: harness, gateway, model, params):
 *
 * - the profile: one of the instance's, or none — «use the instance default (<name>)», the profile
 *   that runs agents without one of their own;
 * - the small overrides on top of it: effort, and a budget per run where the harness takes one.
 *   Saved as agent.engineProfile = "id" (as is) or { profile, params } (PATCH /agents/:name);
 * - an external worker (Polpo never runs its tasks; an outside worker claims them through the API);
 * - legacy engine fields (agent.engine / agent.model, from before profiles): shown read-only, with
 *   «convert to profile» — a profile matching them (same harness and model) with the effort and
 *   budget that differ as overrides, else a new profile from what they resolve to — after which the
 *   legacy fields are dropped. New engines are never set as legacy fields from here.
 *
 * A disabled agent (a migrated clone) takes no new work: shown as a badge.
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ArrowRightLeft, Cpu, Loader2, Save, Trash2 } from "lucide-react";
import type { EngineProfile, EngineResolution, EnginesView } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { harnessesApi, type HarnessSession } from "@/lib/harnesses-api";
import { suggestProfileId } from "@/lib/engines";
import {
  agentEngineSummary, engineEditorFormFrom, engineSelectionFromForm, legacyEngineOf, legacyEngineText, profileForLegacy, type EngineEditorForm,
} from "@/lib/agent-engine-summary";
import { EngineSummaryRows } from "./agent-engine-summary-card";
import { EngineProfileFields, EXTERNAL_ENGINE } from "./engine-profile-fields";
import { useAgentDetail } from "./agent-detail-context";

const EXTERNAL = EXTERNAL_ENGINE;

export function AgentEngineCard() {
  const { state: { agent }, actions: { refetch }, meta: { agentName } } = useAgentDetail();
  const a = agent as typeof agent & { engine?: unknown; engineProfile?: unknown; disabled?: boolean; reasoning?: string };
  const external = a.engine === "external";
  const legacy = legacyEngineOf(a);
  const saved = useMemo(() => engineEditorFormFrom(a.engineProfile), [a.engineProfile]);
  const savedProfile = external ? EXTERNAL : saved.profile;
  const [form, setForm] = useState<EngineEditorForm>({ ...saved, profile: savedProfile });
  const [engines, setEngines] = useState<EnginesView | null>(null);
  const [resolution, setResolution] = useState<EngineResolution | null>(null);
  const [sessions, setSessions] = useState<HarnessSession[]>([]);
  const [busy, setBusy] = useState(false);
  const savedKey = JSON.stringify([a.engineProfile ?? null, a.engine ?? null, a.model ?? null]);

  useEffect(() => { setForm({ ...saved, profile: savedProfile }); }, [saved, savedProfile]);
  useEffect(() => {
    void harnessesApi.engines().then(setEngines).catch(() => setEngines(null));
    void harnessesApi.sessions({ agent: agentName }).then(setSessions).catch(() => setSessions([]));
  }, [agentName]);
  useEffect(() => {
    void harnessesApi.resolve(agentName).then(setResolution).catch(() => setResolution(null));
  }, [agentName, savedKey]);

  if (!engines) return null;
  const profiles = engines.profiles;
  const def = engines.defaultProfile;
  const chosen = form.profile && form.profile !== EXTERNAL ? profiles.find((p) => p.id === form.profile) : undefined;
  const built = engineSelectionFromForm(form.profile === EXTERNAL ? { profile: "", effort: "", maxBudgetUsd: "" } : form, chosen);
  const changed = form.profile !== savedProfile || form.effort !== saved.effort || form.maxBudgetUsd !== saved.maxBudgetUsd;
  const summary = agentEngineSummary(a, engines, external ? undefined : resolution?.resolved);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); await refetch(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };

  const save = () => run(async () => {
    if (form.profile === EXTERNAL) {
      await harnessesApi.setEngine(agentName, "external");
      if (a.engineProfile) await harnessesApi.setEngineSelection(agentName, null);
      toast.success("An external worker does its tasks");
      return;
    }
    if (built.error) throw new Error(built.error);
    if (external) await harnessesApi.setEngine(agentName, "polpo");
    await harnessesApi.setEngineSelection(agentName, built.selection ?? null);
    toast.success(form.profile ? `Runs on profile ${form.profile}${typeof built.selection === "object" && built.selection ? " with overrides" : ""}` : def ? `Runs on the instance default (${def})` : "No profile of its own");
  });

  const convert = () => run(async () => {
    if (!legacy) return;
    const match = profileForLegacy(legacy, profiles);
    let selection = match?.selection;
    if (!selection) {
      const r = resolution?.resolved;
      if (!r || resolution?.problem || r.problem) throw new Error("No profile matches its engine: create one in Settings → Engines, then pick it here");
      const id = (() => {
        const base = suggestProfileId(r.harness, r.gateway, r.model) || `${agentName}-engine`;
        let n = 1; let out = base;
        while (profiles.some((p) => p.id === out)) out = `${base}-${++n}`;
        return out;
      })();
      const profile: EngineProfile = {
        id, label: `${agentName}'s engine`, harness: r.harness,
        ...(r.gateway ? { gateway: r.gateway } : {}), ...(r.model ? { model: r.model } : {}),
        ...(Object.keys(r.params ?? {}).length ? { params: r.params } : {}),
      };
      await harnessesApi.createProfile(profile);
      selection = id;
    }
    await harnessesApi.setEngineSelection(agentName, selection);
    await harnessesApi.clearLegacyEngine(agentName);
    setEngines(await harnessesApi.engines().catch(() => engines));
    toast.success(`Converted to profile ${typeof selection === "string" ? selection : selection.profile}`);
  });

  const dropLegacy = () => run(async () => {
    await harnessesApi.clearLegacyEngine(agentName);
    toast.success("Legacy engine fields removed");
  });

  const legacyMatch = legacy ? profileForLegacy(legacy, profiles) : undefined;

  return (
    <Card className="gap-0 border-border/40 bg-card/80 py-0 backdrop-blur-surface" data-testid="agent-engine-card">
      <CardContent className="min-w-0 space-y-3 px-4 py-3 text-xs">
        <div className="flex items-center gap-1.5 text-label text-muted-foreground">
          <Cpu className="h-3 w-3" /> Engine
          {a.disabled && <Badge variant="outline" className="border-warning/30 text-micro font-normal text-warning" title="This agent takes no new work (e.g. a clone migrated into a profile)" data-testid="agent-disabled-badge">Disabled</Badge>}
        </div>

        {/* the profile, and the small overrides on top of it */}
        <div className="space-y-2" data-testid="agent-engine-profile">
          <EngineProfileFields engines={engines} form={form} onChange={setForm} allowExternal />
          {form.profile === EXTERNAL && (
            <p className="text-muted-foreground" data-testid="agent-external-note">
              Polpo never runs this agent&apos;s tasks: when one is ready it waits for an outside worker — a Claude Code subagent, a script, a person — that claims it,
              does the work and completes it through the API (<span className="font-mono">/api/v1/external</span>, or the polpo_external_* MCP tools).
              Give the worker a key with the <span className="font-mono">polpo:external</span> scope (Settings → MCP access).
            </p>
          )}
          {built.error && form.profile !== EXTERNAL && <p className="text-destructive">{built.error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" className="h-8 text-xs" disabled={!changed || busy || !!built.error} onClick={() => void save()} data-testid="agent-engine-profile-save">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save engine
            </Button>
            <span className="text-muted-foreground">Profiles and the instance default are set up in <Link to="/config?section=engines" className="underline">Settings → Engines</Link>.</span>
          </div>
        </div>

        {/* what it runs on now */}
        {!external && summary.rows.length > 0 && (
          <div className="space-y-1.5 border-t border-border/40 pt-3" data-testid="agent-engine-now">
            <p className="text-label text-muted-foreground">Runs on now</p>
            <EngineSummaryRows summary={summary} testId="agent-engine-now-rows" />
          </div>
        )}

        {/* legacy engine fields: read-only, convert to a profile */}
        {legacy && (
          <div className="space-y-2 rounded-md border border-warning/30 bg-warning/5 p-2.5" data-testid="agent-legacy-engine">
            <p className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline" className="border-warning/40 text-micro font-normal text-warning">Legacy engine fields</Badge>
              <span className="min-w-0 break-words font-mono" data-testid="agent-legacy-engine-text">{legacyEngineText(legacy)}</span>
            </p>
            <p className="text-muted-foreground">
              {saved.profile
                ? "Not in use: its profile replaces them at run time."
                : "It runs on these fields (set before engine profiles; they can no longer be edited here). Convert them to a profile to reuse them and see overrides."}
            </p>
            <div className="flex flex-wrap gap-2">
              {saved.profile ? (
                <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => void dropLegacy()} data-testid="agent-legacy-drop">
                  <Trash2 className="h-3.5 w-3.5" /> Remove legacy fields
                </Button>
              ) : (
                <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => void convert()} data-testid="agent-legacy-convert"
                  title={legacyMatch ? `Use profile ${legacyMatch.profile.id}${typeof legacyMatch.selection === "object" ? " with overrides" : ""}` : "Create a profile from the engine it resolves to"}>
                  <ArrowRightLeft className="h-3.5 w-3.5" /> Convert to profile{legacyMatch ? ` ${legacyMatch.profile.id}` : ""}
                </Button>
              )}
            </div>
          </div>
        )}

        {sessions.length > 0 && (
          <p className="text-muted-foreground" data-testid="agent-harness-sessions">
            {sessions.length} harness session(s) · ${sessions.reduce((t, s) => t + s.costUsd, 0).toFixed(4)} so far
            {sessions.some((s) => s.live) ? " · one is running now" : ""}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
