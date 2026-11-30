import { useState, useEffect, useMemo } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Card, CardContent } from "@/components/ui/card";
import {
  ArrowLeft,
  Loader2,
  Workflow,
  Hash,
  Asterisk,
  ListChecks,
  FileJson,
  Play,
} from "lucide-react";
import { RunPlaybookDialog } from "@/pages/playbooks";
import { ReactFlowProvider } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { usePlaybooks, useAgents, useEngines } from "@polpo-ai/react";
import { withPlaybookTaskEngineOverride, isTemplatedEngineOverride } from "@/lib/task-engine";
import type {
  PlaybookDefinition,
  PlaybookParameter,
} from "@polpo-ai/react";
import { toast } from "sonner";
import { JsonBlock } from "@/components/json-block";
import {
  MissionGraphInner,
  TaskStepCard,
} from "@/pages/mission-detail";
import { parseMissionData, type MissionTaskDef } from "@/lib/mission-data";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { AgentModelWithEngine } from "@/components/shared/model-with-engine";
import { PageFill } from "@/components/layout/page-scroll";

// ── Parameter detail card ──

function ParamCard({ param }: { param: PlaybookParameter }) {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-border/40 bg-card/60 px-3 py-2.5">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <code className="text-xs font-semibold font-mono">{`{{${param.name}}}`}</code>
          {param.required && (
            <Badge variant="outline" className="text-micro px-1 py-0 text-destructive gap-0.5">
              <Asterisk className="h-2 w-2" />
              required
            </Badge>
          )}
          <Badge variant="secondary" className="text-micro px-1 py-0">
            {param.type ?? "string"}
          </Badge>
        </div>
        <p className="text-caption text-muted-foreground mt-1">{param.description}</p>
        <div className="flex items-center gap-3 mt-1.5 text-micro text-muted-foreground">
          {param.default !== undefined && (
            <span>Default: <code className="font-mono bg-muted/40 px-1 rounded-xs">{String(param.default)}</code></span>
          )}
          {param.enum && param.enum.length > 0 && (
            <span>Values: {param.enum.map(String).join(", ")}</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Main page ──

export function PlaybookDetailPage() {
  const { name } = useParams<{ name: string }>();
  const navigate = useNavigate();
  const { getPlaybook, savePlaybook, runPlaybook } = usePlaybooks();
  const { agents } = useAgents();
  const { engines } = useEngines();
  const [runOpen, setRunOpen] = useState(false);

  // Runs the playbook: it becomes a mission, opened right away.
  const handleRun = async (playbookName: string, params: Record<string, string | number | boolean>) => {
    try {
      const result = await runPlaybook(playbookName, params);
      toast.success(`Playbook "${playbookName}" started — ${result.tasks} task${result.tasks !== 1 ? "s" : ""} created`);
      navigate(`/missions/${result.mission.id}`);
    } catch (e) {
      toast.error(`Run failed: ${(e as Error).message}`);
      throw e;
    }
  };

  // The fetched playbook is tagged with the name it was loaded for, so a
  // route change shows the loader without resetting state in the effect.
  const [loaded, setLoaded] = useState<{ name: string; playbook: PlaybookDefinition | null } | null>(null);
  const loading = !loaded || loaded.name !== name;
  const playbook = loaded && !loading ? loaded.playbook : null;

  useEffect(() => {
    if (!name) return;
    getPlaybook(name)
      .then((pb) => setLoaded({ name, playbook: pb }))
      .catch((e) => {
        toast.error(`Failed to load playbook: ${(e as Error).message}`);
        navigate("/playbooks");
        setLoaded({ name, playbook: null });
      });
  }, [name, getPlaybook, navigate]);

  // Parse the mission body for the graph
  const parsed = useMemo(() => {
    if (!playbook?.mission) return null;
    return parseMissionData(JSON.stringify(playbook.mission));
  }, [playbook]);

  // Optional volatile team declared inline in the playbook mission
  const missionTeam: unknown = (playbook?.mission as { team?: unknown } | undefined)?.team;
  const volatileTeam = Array.isArray(missionTeam)
    ? (missionTeam as Array<{ name: string; role?: string; model?: string; engine?: unknown }>)
    : null;

  const taskDefs = parsed?.tasks ?? [];
  const checkpoints = parsed?.checkpoints;
  const delays = parsed?.delays;
  const decisions = parsed?.decisions;
  const params = playbook?.parameters ?? [];
  const requiredParams = params.filter((p) => p.required);

  // No-op: playbook preview has no live tasks
  const findLiveTask = () => undefined;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!playbook) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground">
        Playbook not found
      </div>
    );
  }

  return (
    <PageFill className="gap-4">
      {/* Header */}
      <div className="flex items-center gap-3 shrink-0">
        <Button variant="ghost" size="sm" onClick={() => navigate("/playbooks")} className="shrink-0">
          <ArrowLeft className="h-4 w-4" />
        </Button>

        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10">
          <Workflow className="h-5 w-5 text-primary" />
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="font-heading text-h2 truncate">{playbook.name}</h1>
            <Badge variant="secondary" className="text-micro gap-1 px-1.5 py-0">
              <Hash className="h-2 w-2" />
              {params.length} param{params.length !== 1 ? "s" : ""}
            </Badge>
            {requiredParams.length > 0 && (
              <Badge variant="outline" className="text-micro gap-0.5 px-1.5 py-0 text-destructive">
                <Asterisk className="h-2 w-2" />
                {requiredParams.length} required
              </Badge>
            )}
            <Badge variant="outline" className="text-micro gap-1 px-1.5 py-0">
              <ListChecks className="h-2 w-2" />
              {taskDefs.length} task{taskDefs.length !== 1 ? "s" : ""}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">{playbook.description}</p>
          {playbook.missionName && (
            <p className="text-xs text-muted-foreground mt-0.5" title="Name of the mission each run creates">
              Mission name: <span className="font-mono text-foreground">{playbook.missionName}</span>
            </p>
          )}
        </div>

        <Button
          size="sm"
          className="shrink-0 gap-1.5"
          disabled={taskDefs.length === 0}
          title={taskDefs.length === 0 ? "The playbook has no tasks" : "Run the playbook"}
          onClick={() => setRunOpen(true)}
        >
          <Play className="h-3.5 w-3.5" /> Run
        </Button>
        {runOpen && (
          <RunPlaybookDialog
            playbook={{ name: playbook.name, description: playbook.description, parameters: params }}
            open={true}
            onOpenChange={(open) => { if (!open) setRunOpen(false); }}
            onRun={handleRun}
          />
        )}

      </div>

      {/* Tabs */}
      <Tabs defaultValue="graph" className="flex flex-col flex-1 min-h-0">
        <TabsList className="shrink-0">
          <TabsTrigger value="graph" className="text-small">
            <Workflow className="h-3.5 w-3.5" />
            Graph
          </TabsTrigger>
          <TabsTrigger value="tasks" className="text-small">
            <ListChecks className="h-3.5 w-3.5" />
            Tasks
          </TabsTrigger>
          <TabsTrigger value="parameters" className="text-small">
            <Hash className="h-3.5 w-3.5" />
            Parameters
          </TabsTrigger>
          <TabsTrigger value="json" className="text-small">
            <FileJson className="h-3.5 w-3.5" />
            Raw JSON
          </TabsTrigger>
        </TabsList>

        {/* Graph tab */}
        <TabsContent value="graph" className="flex-1 min-h-0 mt-0">
          <div className="h-full rounded-lg border border-border/40 overflow-hidden">
            {/* Blueprint banner */}
            <div className="flex items-center gap-2 px-4 py-2 border-b border-border/30 bg-muted/20">
              <Workflow className="h-3.5 w-3.5 text-primary/60" />
              <span className="text-caption text-muted-foreground">
                Playbook preview — placeholders shown as <code className="text-micro bg-muted/50 px-1 rounded-xs">{`{{param}}`}</code>
              </span>
            </div>
            <div className="h-[calc(100%-36px)]">
              <ReactFlowProvider>
                <MissionGraphInner
                  taskDefs={taskDefs}
                  findLiveTask={findLiveTask}
                  checkpoints={checkpoints}
                  delays={delays}
                  decisions={decisions}
                />
              </ReactFlowProvider>
            </div>
          </div>
        </TabsContent>

        {/* Tasks tab */}
        <TabsContent value="tasks" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="py-4 pr-4">
              {/* Blueprint banner */}
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-border/30 bg-muted/20 mb-4">
                <Workflow className="h-3.5 w-3.5 text-primary/60" />
                <span className="text-caption text-muted-foreground">
                  Playbook blueprint — {taskDefs.length} task{taskDefs.length !== 1 ? "s" : ""} defined
                </span>
              </div>

              {/* Task stepper */}
              <div className="space-y-0">
                {taskDefs.map((td: MissionTaskDef, i: number) => (
                  <TaskStepCard
                    key={i}
                    taskDef={td}
                    index={i}
                    isLast={i === taskDefs.length - 1}
                    navigate={navigate}
                    agent={agents.find((a) => a.name === (td.assignTo ?? "").split("@")[0])}
                    // a {{param}} entry is filled when the playbook runs: shown, not edited here
                    onEngineOverrideChange={playbook && !isTemplatedEngineOverride(td.engineOverride) ? async (engineOverride) => {
                      const next = { ...playbook, mission: withPlaybookTaskEngineOverride(playbook.mission, td.title, engineOverride) };
                      await savePlaybook(next);
                      setLoaded({ name: playbook.name, playbook: next });
                    } : undefined}
                    profiles={engines.profiles}
                  />
                ))}
              </div>
            </div>
          </ScrollArea>
        </TabsContent>

        {/* Parameters tab */}
        <TabsContent value="parameters" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="max-w-2xl mx-auto py-4 pr-4 space-y-4">
              {params.length === 0 ? (
                <Card>
                  <CardContent className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                    <Hash className="h-8 w-8 mb-3 text-muted-foreground/30" />
                    <p className="text-sm">This playbook takes no parameters</p>
                  </CardContent>
                </Card>
              ) : (
                <>
                  <div className="flex items-center justify-between">
                    <p className="text-xs text-muted-foreground">
                      {params.length} parameter{params.length !== 1 ? "s" : ""}{" "}
                      ({requiredParams.length} required)
                    </p>
                  </div>
                  <div className="space-y-2">
                    {params.map((p) => (
                      <ParamCard key={p.name} param={p} />
                    ))}
                  </div>
                </>
              )}

              {/* Team section if volatile team is defined */}
              {volatileTeam && (
                <div className="mt-6">
                  <p className="text-label text-muted-foreground mb-2">Volatile Team</p>
                  <div className="space-y-2">
                    {volatileTeam.map((member, i) => (
                      <div key={i} className="flex items-center gap-3 rounded-lg border border-border/40 bg-card/60 px-3 py-2">
                        <AgentAvatar name={member.name} size="md" iconClassName="shrink-0" />
                        <div className="min-w-0">
                          <span className="text-xs font-semibold">{member.name}</span>
                          {member.role && <p className="text-micro text-muted-foreground mt-0.5 line-clamp-2">{member.role}</p>}
                          {!!(member.model || member.engine) && <p className="flex text-micro text-muted-foreground"><AgentModelWithEngine agent={member} mono size={12} testId="playbook-member-model" /></p>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        {/* Raw JSON tab */}
        <TabsContent value="json" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="p-4">
              <JsonBlock
                data={playbook}
                className="text-caption leading-relaxed font-mono bg-muted/30 border border-border/20 rounded-lg p-4 whitespace-pre-wrap overflow-x-auto"
              />
            </div>
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </PageFill>
  );
}
