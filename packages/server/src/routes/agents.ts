import { normalizeSandboxSettings } from "@polpo-ai/core/sandbox";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { join, extname } from "node:path";
import { agentLinesChart, agentNotifyChannelWarnings, normalizeAgentNotifyChannels, normalizeConnectorTools, normalizeTalksTo, unknownComputersProblem, type FileSystem } from "@polpo-ai/core";
import { AddAgentSchema, UpdateAgentSchema, RenameTeamSchema, AddTeamSchema } from "../schemas.js";
import { redactAgentConfig, redactTeam, sanitizeTranscriptEntry } from "../security.js";
import { buildETag, contentFingerprint, handleConditional } from "../etag.js";
import { decodeCursor, encodeCursor } from "../pagination.js";
import { DEPLOY_GATE_MAX_WAIT_MS, registerAgentVersionRoutes, versionErrorResponse, type AgentVersionDeps } from "./agent-versions.js";
import { deployGateFailures } from "@polpo-ai/core/agent-suites";
import { registerAgentTestRoutes, type AgentTestRouteDeps } from "./agent-tests.js";
import { registerAgentSuiteRoutes, type AgentSuiteRouteDeps } from "./agent-suites.js";
import { AGENT_FIELD_CLASSIFICATION } from "@polpo-ai/core/agent-versions";

interface IndexedRunLog {
  file: string;
  runId: string;
  taskId: string;
  startedAt?: string;
}

interface ActivityLogIndex {
  signature: string;
  byTaskId: Map<string, IndexedRunLog[]>;
  /** Each log file's header as read once (null: not a task run log). Files without a header yet are left out, so they are read again. */
  byFile: Map<string, IndexedRunLog | null>;
}

const activityLogIndexes = new Map<string, ActivityLogIndex>();

/** Header reads at once while indexing (thousands of run logs: never all in parallel). */
const INDEX_READ_CONCURRENCY = 16;
/** A run log's header line is small; this is enough to hold it without reading the log. */
const RUN_HEADER_BYTES = 8192;

async function readRunHeader(fs: FileSystem, path: string): Promise<string> {
  if (fs.readFileHead) return fs.readFileHead(path, RUN_HEADER_BYTES);
  return fs.readFile(path);
}

async function indexActivityLogs(fs: FileSystem, logsDir: string): Promise<ActivityLogIndex> {
  const files = (await fs.readdir(logsDir))
    .filter((file) => file.startsWith("run-") && file.endsWith(".jsonl"))
    .sort();
  const signature = files.join("\0");
  const cached = activityLogIndexes.get(logsDir);
  if (cached?.signature === signature) return cached;

  // Only files not seen before are read (a new run adds one file: one header read, not thousands),
  // and only their first line, a few at a time.
  const byFile = new Map<string, IndexedRunLog | null>();
  const toRead: string[] = [];
  for (const file of files) {
    const known = cached?.byFile.get(file);
    if (known !== undefined) byFile.set(file, known);
    else toRead.push(file);
  }
  let next = 0;
  const worker = async () => {
    while (next < toRead.length) {
      const file = toRead[next++]!;
      try {
        const content = await readRunHeader(fs, join(logsDir, file));
        const newline = content.indexOf("\n");
        if (newline < 0 && content.length >= RUN_HEADER_BYTES) { byFile.set(file, null); continue; }
        const firstLine = newline >= 0 ? content.slice(0, newline) : content;
        const header = JSON.parse(firstLine);
        if (!header?._run || typeof header.taskId !== "string") { byFile.set(file, null); continue; }
        const runId = typeof header.runId === "string"
          ? header.runId
          : file.slice("run-".length, -".jsonl".length);
        byFile.set(file, {
          file,
          runId,
          taskId: header.taskId,
          startedAt: typeof header.startedAt === "string" ? header.startedAt : undefined,
        });
      } catch {
        // A runner may have created the file but not written its header yet: read it again next time.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(INDEX_READ_CONCURRENCY, toRead.length) }, worker));

  const byTaskId = new Map<string, IndexedRunLog[]>();
  for (const file of files) {
    const entry = byFile.get(file);
    if (!entry) continue;
    const runs = byTaskId.get(entry.taskId) ?? [];
    runs.push(entry);
    byTaskId.set(entry.taskId, runs);
  }

  const index = { signature, byTaskId, byFile };
  activityLogIndexes.set(logsDir, index);
  return index;
}

function compareRunLogs(a: IndexedRunLog, b: IndexedRunLog): number {
  const aTime = a.startedAt ? Date.parse(a.startedAt) : Number.NaN;
  const bTime = b.startedAt ? Date.parse(b.startedAt) : Number.NaN;
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
  if (a.startedAt && b.startedAt && a.startedAt !== b.startedAt) return a.startedAt.localeCompare(b.startedAt);
  return a.runId.localeCompare(b.runId);
}

/**
 * Slim agent for list rows (`/agents?summary=true`, `/agents/teams?summary=true`): identity bits the
 * rows render plus `capabilities` counts; drops prompts, tool lists, skills, MCP servers.
 */
function slimAgent(a: any) {
  const id = a.identity && typeof a.identity === "object" ? a.identity : null;
  const slimIdentity = id ? {
    ...(id.displayName ? { displayName: id.displayName } : {}),
    ...(id.title ? { title: id.title } : {}),
    ...(id.avatar ? { avatar: id.avatar } : {}),
    ...(id.company ? { company: id.company } : {}),
    ...(id.email ? { email: id.email } : {}),
  } : undefined;
  return {
    name: a.name,
    role: a.role,
    model: a.model,
    team: a.team,
    reportsTo: a.reportsTo,
    ...(a.talksTo ? { talksTo: a.talksTo } : {}),
    volatile: a.volatile,
    createdAt: a.createdAt,
    ...(slimIdentity && Object.keys(slimIdentity).length > 0 ? { identity: slimIdentity } : {}),
    capabilities: {
      tools: Array.isArray(a.allowedTools) ? a.allowedTools.length : 0,
      skills: Array.isArray(a.skills) ? a.skills.length : 0,
      mcpServers: a.mcpServers && typeof a.mcpServers === "object"
        ? Object.keys(a.mcpServers).length
        : 0,
    },
  };
}

/**
 * Agent/team management routes.
 */
export function agentRoutes(getDeps: () => {
  getAgents: () => Promise<any[]>;
  addAgent: (agent: any, teamName?: string) => Promise<void>;
  removeAgent: (name: string) => Promise<boolean>;
  updateAgent: (name: string, updates: any) => Promise<any>;
  getTeams: () => Promise<any[]>;
  getTeam: (name?: string) => Promise<any>;
  addTeam: (team: any) => Promise<void>;
  removeTeam: (name: string) => Promise<boolean>;
  renameTeam: (oldName: string, newName: string) => Promise<void>;
  taskStore: any;
  runStore: any;
  polpoDir: string;
  fs?: FileSystem;
  /** The instance's computer ids (settings.computers), to check agents' computers and defaultComputer. */
  computerIds?: () => string[];
  /** The configured notification channels' names: notifyChannels naming another one gets a warning (not an error). */
  notificationChannelIds?: () => string[];
  /** Why an engine selection (agent.engineProfile) cannot be used (unknown profile, gateway…): null when it can. */
  engineSelectionProblem?: (selection: unknown) => Promise<string | null>;
  /** Why a voice call's engine cannot run the agent's spoken turns (it must resolve and land on Polpo's engine); null when it can. */
  voiceEngineProblem?: (agent: string, selection: unknown) => Promise<string | null>;
  /**
   * Agent versioning (draft → publish → deploy). Absent: updates are written live as before.
   */
  versions?: AgentVersionDeps & {
    /** Change the draft and, as asked, publish and deploy (see Orchestrator.updateAgentVersioned). */
    update: (name: string, updates: any, opts: { actor: string; mode: "draft" | "publish" | "deploy"; bump?: "major" | "minor" | "patch"; version?: string; note?: string; gateWaitMs?: number }) => Promise<{
      agent: any; draftChanged: boolean; published?: any; deployed?: any;
      /** mode deploy through the deploy gate (required suites): deployed, pending or blocked. */
      deploy?: { status: "deployed" | "pending" | "blocked"; message: string; gate?: any };
      /** mode publish: the publish checks started (suites with gate.onPublish). */
      check?: any;
    }>;
    /** settings.agents.versioning.autoDeployApiUpdates (default true). */
    autoDeploy: () => boolean;
  };
  /** Agent tests (POST/GET /agents/:name/tests, …/fix). Absent: the routes answer 409. */
  tests?: AgentTestRouteDeps;
  /** Agent suites (/agents/:name/suites…, /agents/:name/suite-runs…). Absent: the routes answer 409. */
  suites?: AgentSuiteRouteDeps;
}): OpenAPIHono {
  const app = new OpenAPIHono();

  /** The update mode a PATCH asks for (publish / deploy flags, else the instance setting). */
  const updateMode = (deps: { versions?: { autoDeploy: () => boolean } }, body: { publish?: boolean; deploy?: boolean }): "draft" | "publish" | "deploy" => {
    if (body.deploy === true) return "deploy";
    if (body.publish === true) return "publish";
    if (body.publish === false) return "draft";
    return deps.versions?.autoDeploy() === false ? "draft" : "deploy";
  };

  /** The versioning state shown with an agent (production version, latest, draft). */
  const versionState = async (deps: { versions?: AgentVersionDeps }, agent: any) => {
    if (!deps.versions || agent?.volatile) return undefined;
    try {
      const st = await deps.versions.versioning().state(agent.name);
      return {
        production: st.production, latest: st.latest, pointers: st.pointers, versions: st.versions,
        draft: { exists: st.draft.exists, hasChanges: st.draft.hasChanges, changedFields: st.draft.changes.map((c) => c.field),
          ...(st.draft.baseVersion ? { baseVersion: st.draft.baseVersion } : {}), stale: st.draft.stale, ...(st.draft.warning ? { warning: st.draft.warning } : {}),
          ...(st.draft.updatedAt ? { updatedAt: st.draft.updatedAt, updatedBy: st.draft.updatedBy } : {}),
          ...(st.draft.suggestedBump ? { suggestedBump: st.draft.suggestedBump, nextVersion: st.draft.nextVersion } : {}) },
      };
    } catch { return undefined; }
  };

  /** notifyChannels naming channels that are not configured (yet): warnings, the field is kept. */
  const notifyWarnings = (deps: { notificationChannelIds?: () => string[] }, value: unknown): string[] =>
    deps.notificationChannelIds ? agentNotifyChannelWarnings(normalizeAgentNotifyChannels(value), deps.notificationChannelIds()) : [];

  /** An error for computers/defaultComputer naming a computer the instance does not have, else null. */
  const badComputers = (deps: { computerIds?: () => string[] }, body: { computers?: string[]; defaultComputer?: string }): string | null => {
    const problem = unknownComputersProblem(deps.computerIds?.() ?? [], body);
    return problem ? problem.replace(/ first\)$/, " first: POST /computers)") : null;
  };

  // GET /agents — list agents
  const listAgentsRoute = createRoute({
    method: "get",
    path: "/",
    tags: ["Agents"],
    summary: "List agents",
    request: {
      query: z.object({
        summary: z.union([z.literal("true"), z.literal("false")]).optional().openapi({
          description: "If `true`, returns a slim projection: only the identity bits the list rows render (displayName, title, avatar, company, email) plus pre-computed `capabilities` counts. Drops `allowedTools`, `allowedPaths`, `skills`, `mcpServers`, `systemPrompt`, `reasoning`, `browserProfile`, `emailAllowedDomains`, `suggestions`, and the bulky `identity.responsibilities/bio/personality/tone/timezone`. Default `false` for backwards compat.",
        }),
      }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.array(z.any()) }) } },
        description: "List of agents",
      },
      304: {
        description: "Not modified — client has the current list per ETag",
      },
    },
  });

  app.openapi(listAgentsRoute, async (c) => {
    const deps = getDeps();
    const agents = await deps.getAgents();
    const redacted = agents.map(redactAgentConfig);
    const { summary } = c.req.valid("query");

    if (summary === "true") {
      const slim = redacted.map(slimAgent);
      const etag = buildETag(contentFingerprint(slim));
      if (handleConditional(c, etag)) return c.body(null, 304);
      return c.json({ ok: true, data: slim });
    }

    const etag = buildETag(contentFingerprint(redacted));
    if (handleConditional(c, etag)) return c.body(null, 304);
    return c.json({ ok: true, data: redacted });
  });

  // POST /agents — add agent
  const addAgentRoute = createRoute({
    method: "post",
    path: "/",
    tags: ["Agents"],
    summary: "Add agent",
    request: {
      body: { content: { "application/json": { schema: AddAgentSchema } } },
    },
    responses: {
      201: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ added: z.boolean(), warnings: z.array(z.string()).optional().openapi({ description: "e.g. notifyChannels naming a channel that is not configured (yet)" }) }) }) } },
        description: "Agent added",
      },
      400: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
        description: "Invalid input (e.g. an unknown computer)",
      },
    },
  });

  app.openapi(addAgentRoute, async (c) => {
    const deps = getDeps();
    const body = c.req.valid("json");
    const computersError = badComputers(deps, body);
    if (computersError) return c.json({ ok: false, error: computersError, code: "VALIDATION_ERROR" }, 400);
    if (body.engineProfile) {
      const problem = await deps.engineSelectionProblem?.(body.engineProfile);
      if (problem) return c.json({ ok: false, error: `engineProfile: ${problem}`, code: "INVALID_ENGINE_PROFILE" }, 400);
    }
    if (body.voiceCall?.engine) {
      const problem = await deps.voiceEngineProblem?.(body.name, body.voiceCall.engine);
      if (problem) return c.json({ ok: false, error: `voiceCall.engine: ${problem}`, code: "INVALID_ENGINE_PROFILE" }, 400);
    }
    const teamName = c.req.query("team");

    try {
      await deps.addAgent({
        name: body.name,
        role: body.role,
        model: body.model,
        allowedTools: body.allowedTools,
        systemPrompt: body.systemPrompt,
        skills: body.skills,
        suggestions: body.suggestions,
        maxTurns: body.maxTurns,
        runtime: body.runtime,
        loops: body.loops,
        pipeline: body.pipeline,
        identity: body.identity,
        reportsTo: body.reportsTo,
        ...(body.talksTo ? { talksTo: normalizeTalksTo(body.talksTo) } : {}),
        browserProfile: body.browserProfile,
        browserEgress: body.browserEgress,
        browserHeaded: body.browserHeaded,
        ...(body.computers !== undefined && { computers: body.computers }),
        ...(body.defaultComputer ? { defaultComputer: body.defaultComputer } : {}),
        ...(body.engine && body.engine !== "polpo" ? { engine: body.engine } : {}),
        ...(body.engineProfile ? { engineProfile: body.engineProfile } : {}),
        ...(body.disabled ? { disabled: true } : {}),
        ...(body.outputStorage ? { outputStorage: body.outputStorage } : {}),
        ...(body.voiceReplies !== undefined && { voiceReplies: body.voiceReplies }),
        ...(body.voice ? { voice: body.voice } : {}),
        ...(body.voiceCall ? { voiceCall: body.voiceCall } : {}),
        ...(body.imageModel?.trim() ? { imageModel: body.imageModel.trim() } : {}),
        ...(body.progressiveTools !== undefined && { progressiveTools: body.progressiveTools }),
        ...(normalizeConnectorTools(body.connectorTools) ? { connectorTools: normalizeConnectorTools(body.connectorTools) } : {}),
        ...(normalizeAgentNotifyChannels(body.notifyChannels) ? { notifyChannels: normalizeAgentNotifyChannels(body.notifyChannels) } : {}),
        ...(body.notifyRateLimit !== undefined && { notifyRateLimit: body.notifyRateLimit }),
        ...(body.learning !== undefined && { learning: body.learning }),
        ...(body.drive !== undefined && { drive: body.drive }),
      }, teamName);
    } catch (err) {
      // an engine the settings do not allow (harness not enabled, no computer that can run it)
      if ((err as Error)?.name === "HarnessConfigError") return c.json({ ok: false, error: (err as Error).message, code: "VALIDATION_ERROR" }, 400);
      throw err;
    }

    const warnings = notifyWarnings(deps, body.notifyChannels);
    return c.json({ ok: true, data: { added: true, ...(warnings.length ? { warnings } : {}) } }, 201);
  });

  // DELETE /agents/:name — remove agent
  const deleteAgentRoute = createRoute({
    method: "delete",
    path: "/{name}",
    tags: ["Agents"],
    summary: "Remove agent",
    request: {
      params: z.object({ name: z.string() }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ removed: z.boolean() }) }) } },
        description: "Agent removed",
      },
      404: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
        description: "Agent not found",
      },
    },
  });

  app.openapi(deleteAgentRoute, async (c) => {
    const deps = getDeps();
    const { name } = c.req.valid("param");
    const removed = await deps.removeAgent(name);
    if (!removed) {
      return c.json({ ok: false, error: "Agent not found", code: "NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, data: { removed: true } }, 200);
  });

  // GET /teams — get all teams
  const getTeamsRoute = createRoute({
    method: "get",
    path: "/teams",
    tags: ["Agents"],
    summary: "List teams",
    request: {
      query: z.object({
        summary: z.union([z.literal("true"), z.literal("false")]).optional().openapi({
          description: "If `true`, each team's `agents` are the slim projection of `/agents?summary=true` (identity bits and `capabilities` counts, no prompts or tool lists). Default `false`: full agents, as before.",
        }),
      }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.array(z.any()) }) } },
        description: "All teams",
      },
    },
  });

  app.openapi(getTeamsRoute, async (c) => {
    const deps = getDeps();
    const teams = (await deps.getTeams()).map(redactTeam);
    if (c.req.valid("query").summary === "true") {
      return c.json({ ok: true, data: teams.map((t: any) => ({ ...t, agents: Array.isArray(t.agents) ? t.agents.map((a: any) => slimAgent(redactAgentConfig(a))) : t.agents })) });
    }
    return c.json({ ok: true, data: teams });
  });

  // GET /team — get single team (default or by ?name= query)
  const getTeamRoute = createRoute({
    method: "get",
    path: "/team",
    tags: ["Agents"],
    summary: "Get team info",
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
        description: "Team info",
      },
    },
  });

  app.openapi(getTeamRoute, async (c) => {
    const deps = getDeps();
    const name = c.req.query("name");
    const team = await deps.getTeam(name);
    return c.json({ ok: true, data: team ? redactTeam(team) : null });
  });

  // POST /teams — add a new team
  const addTeamRoute = createRoute({
    method: "post",
    path: "/teams",
    tags: ["Agents"],
    summary: "Add team",
    request: {
      body: { content: { "application/json": { schema: AddTeamSchema } } },
    },
    responses: {
      201: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ added: z.boolean() }) }) } },
        description: "Team added",
      },
    },
  });

  app.openapi(addTeamRoute, async (c) => {
    const deps = getDeps();
    const body = c.req.valid("json");
    await deps.addTeam({ name: body.name, description: body.description, agents: [] });
    return c.json({ ok: true, data: { added: true } }, 201);
  });

  // DELETE /teams/:name — remove a team
  const deleteTeamRoute = createRoute({
    method: "delete",
    path: "/teams/{name}",
    tags: ["Agents"],
    summary: "Remove team",
    request: {
      params: z.object({ name: z.string() }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ removed: z.boolean() }) }) } },
        description: "Team removed",
      },
      404: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
        description: "Team not found",
      },
    },
  });

  app.openapi(deleteTeamRoute, async (c) => {
    const deps = getDeps();
    const { name } = c.req.valid("param");
    const removed = await deps.removeTeam(name);
    if (!removed) {
      return c.json({ ok: false, error: "Team not found", code: "NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, data: { removed: true } }, 200);
  });

  // PATCH /team — rename team
  const renameTeamRoute = createRoute({
    method: "patch",
    path: "/team",
    tags: ["Agents"],
    summary: "Rename team",
    request: {
      body: { content: { "application/json": { schema: RenameTeamSchema } } },
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
        description: "Team renamed",
      },
    },
  });

  app.openapi(renameTeamRoute, async (c) => {
    const deps = getDeps();
    const body = c.req.valid("json");
    await deps.renameTeam(body.oldName, body.name);
    const updatedTeam = await deps.getTeam(body.name);
    return c.json({ ok: true, data: updatedTeam ? redactTeam(updatedTeam) : null });
  });

  // GET /processes — active agent processes
  const listProcessesRoute = createRoute({
    method: "get",
    path: "/processes",
    tags: ["Agents"],
    summary: "List processes",
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.array(z.any()) }) } },
        description: "Active processes",
      },
    },
  });

  app.openapi(listProcessesRoute, async (c) => {
    const deps = getDeps();
    const state = await deps.taskStore.getState();
    return c.json({ ok: true, data: state.processes || [] });
  });

  // GET /processes/:taskId/activity — activity history for a task (from run JSONL)
  const getActivityRoute = createRoute({
    method: "get",
    path: "/processes/{taskId}/activity",
    tags: ["Agents"],
    summary: "Get task activity",
    description: "Every run's transcript entries, oldest first. Without query params: the full array (as before). "
      + "With `tail`, `after` or `limit`: `{ entries, cursor, hasMore, total }`. `tail=N` returns the last N entries (initial load); "
      + "`after=<cursor>` returns only the entries logged since that cursor (poll with the `cursor` of the previous response); "
      + "`limit` caps a page (`hasMore`: more follow, call again with `after=cursor`). The cursor is opaque (the run and line reached); "
      + "an unknown or stale one returns from the start with `reset: true`, so replace rather than append.",
    request: {
      params: z.object({ taskId: z.string() }),
      query: z.object({
        tail: z.string().optional().openapi({ description: "Only the last N entries (1–5000)." }),
        after: z.string().optional().openapi({ description: "Opaque cursor from a previous response: only newer entries." }),
        limit: z.string().optional().openapi({ description: "At most N entries (1–5000, default 500 in paged mode), oldest first." }),
      }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
        description: "Activity entries (array), or `{ entries, cursor, hasMore, total, reset? }` with `tail`/`after`/`limit`",
      },
    },
  });

  app.openapi(getActivityRoute, async (c) => {
    const deps = getDeps();
    const { taskId } = c.req.valid("param");
    const fs = deps.fs;
    const logsDir = join(deps.polpoDir, "logs");

    if (!fs || !(await fs.exists(logsDir))) {
      return c.json({ ok: true, data: [] });
    }

    const index = await indexActivityLogs(fs, logsDir);
    const runLogs = [...(index.byTaskId.get(taskId) ?? [])];

    // The file can briefly exist without a header while a runner starts. The
    // RunStore lets us include that active log on the next poll without
    // waiting for another file to invalidate the directory index.
    const activeRun = await deps.runStore.getRunByTaskId(taskId);
    if (activeRun && !runLogs.some((item) => item.runId === activeRun.id)) {
      const file = `run-${activeRun.id}.jsonl`;
      if (await fs.exists(join(logsDir, file))) {
        const activeRunLog = {
          file,
          runId: activeRun.id,
          taskId,
          startedAt: activeRun.startedAt,
        };
        runLogs.push(activeRunLog);
        index.byTaskId.set(taskId, [...(index.byTaskId.get(taskId) ?? []), activeRunLog]);
      }
    }

    runLogs.sort(compareRunLogs);
    const query = c.req.valid("query");
    const paged = query.tail !== undefined || query.after !== undefined || query.limit !== undefined;
    // Paged: start reading at the cursor's run (earlier runs are complete and already seen).
    const cursor = paged ? decodeCursor(query.after) : null;
    const cursorRun = cursor && typeof cursor[0] === "string" ? runLogs.findIndex((r) => r.runId === cursor[0]) : -1;
    const reset = query.after !== undefined && cursorRun < 0;
    const firstRun = cursorRun >= 0 ? cursorRun : 0;
    const perRun: Array<{ runId: string; entries: any[] }> = [];
    for (const runLog of runLogs.slice(paged ? firstRun : 0)) {
      try {
        const parsed = (await fs.readFile(join(logsDir, runLog.file)))
          .split("\n")
          .filter(Boolean)
          .map((line: string) => { try { return JSON.parse(line); } catch { return null; } })
          .filter(Boolean)
          .map(sanitizeTranscriptEntry);
        perRun.push({ runId: runLog.runId, entries: parsed });
      } catch {
        // Keep other attempts visible if one log is temporarily unreadable.
        perRun.push({ runId: runLog.runId, entries: [] });
      }
    }
    if (!paged) return c.json({ ok: true, data: perRun.flatMap((r) => r.entries) });

    // Flatten with positions (run, line) so the cursor can resume after the last entry returned.
    const skip = cursorRun >= 0 && typeof cursor![1] === "number" ? cursor![1] : 0;
    const positioned: Array<{ runId: string; line: number; entry: any }> = [];
    perRun.forEach((run, i) => run.entries.forEach((entry, line) => {
      if (i === 0 && line < skip) return;
      positioned.push({ runId: run.runId, line, entry });
    }));
    const clamp = (raw: string | undefined, fallback: number) => Math.max(1, Math.min(5000, parseInt(raw ?? "", 10) || fallback));
    let window = positioned;
    if (query.tail !== undefined) window = window.slice(-clamp(query.tail, 200));
    // a page is capped by `limit` (default 500 when polling with `after`; a bare `tail` is not capped)
    const cap = query.limit !== undefined || query.tail === undefined ? clamp(query.limit, 500) : Infinity;
    const hasMore = window.length > cap;
    if (hasMore) window = window.slice(0, cap);
    const last = window[window.length - 1];
    // cursor: the position after the last entry returned (or where the caller already was)
    const next = last
      ? encodeCursor([last.runId, last.line + 1])
      : cursorRun >= 0 ? query.after!
      : perRun.length ? encodeCursor([perRun[perRun.length - 1].runId, perRun[perRun.length - 1].entries.length])
      : null;
    return c.json({
      ok: true,
      data: {
        entries: window.map((p) => p.entry),
        cursor: next,
        hasMore,
        // every entry of the task (when not resuming from a cursor): "N earlier entries" after a tail
        ...(cursorRun < 0 ? { total: positioned.length } : {}),
        ...(reset ? { reset: true } : {}),
      },
    });
  });

  // /agents/:name/versions, /diff, /draft, /publish, /deploy, /rollback, /deploys (after the static routes)
  registerAgentVersionRoutes(app, () => getDeps());
  // /agents/:name/tests (run, history, one run, fix)
  registerAgentTestRoutes(app, () => getDeps());
  // /agents/:name/suites (suites, dataset import, runs) and /agents/:name/suite-runs
  registerAgentSuiteRoutes(app, () => getDeps());

  // PATCH /agents/:name — update agent (registered after static routes to avoid conflicts with /team)
  const updateAgentRoute = createRoute({
    method: "patch",
    path: "/{name}",
    tags: ["Agents"],
    summary: "Update agent",
    request: {
      params: z.object({ name: z.string() }),
      body: { content: { "application/json": { schema: UpdateAgentSchema } } },
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
        description: "Agent updated",
      },
      400: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
        description: "Invalid input (e.g. an unknown computer)",
      },
      404: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
        description: "Agent not found",
      },
    },
  });

  app.openapi(updateAgentRoute, async (c) => {
    const deps = getDeps();
    const { name } = c.req.valid("param");
    const existing = (await deps.getAgents()).find(a => a.name === name);
    if (!existing) {
      return c.json({ ok: false, error: "Agent not found", code: "NOT_FOUND" }, 404);
    }

    const body = c.req.valid("json");
    // identity changes merge into the draft's identity when the update goes to the draft
    const identityBase = deps.versions && !existing.volatile && body.identity
      ? ((await deps.versions.versioning().draftConfig(name).catch(() => undefined))?.config.identity ?? existing.identity)
      : existing.identity;
    const computersError = badComputers(deps, { computers: body.computers ?? undefined, defaultComputer: body.defaultComputer || undefined });
    if (computersError) return c.json({ ok: false, error: computersError, code: "VALIDATION_ERROR" }, 400);
    if (body.engineProfile) {
      const problem = await deps.engineSelectionProblem?.(body.engineProfile);
      if (problem) return c.json({ ok: false, error: `engineProfile: ${problem}`, code: "INVALID_ENGINE_PROFILE" }, 400);
    }
    if (body.voiceCall?.engine) {
      const problem = await deps.voiceEngineProblem?.(name, body.voiceCall.engine);
      if (problem) return c.json({ ok: false, error: `voiceCall.engine: ${problem}`, code: "INVALID_ENGINE_PROFILE" }, 400);
    }

    // Handle reportsTo: empty string clears it
    let reportsTo: string | undefined = undefined;
    if (typeof body.reportsTo === "string") {
      reportsTo = body.reportsTo.trim() || undefined;
    }

    const updates: Record<string, unknown> = {
      ...(body.role !== undefined && { role: body.role }),
      ...(body.model !== undefined && { model: body.model }),
      ...(body.systemPrompt !== undefined && { systemPrompt: body.systemPrompt }),
      ...(body.skills !== undefined && { skills: body.skills }),
      ...(body.suggestions !== undefined && { suggestions: body.suggestions }),
      ...(body.allowedPaths !== undefined && { allowedPaths: body.allowedPaths }),
      ...(body.allowedTools !== undefined && { allowedTools: body.allowedTools }),
      ...(typeof body.reportsTo === "string" && { reportsTo }),
      // null: no lines (talks to anyone)
      ...(body.talksTo !== undefined && { talksTo: body.talksTo ? normalizeTalksTo(body.talksTo) : undefined }),
      ...(body.reasoning !== undefined && { reasoning: body.reasoning }),
      ...(body.sandbox !== undefined && { sandbox: normalizeSandboxSettings(body.sandbox) }),
      ...(body.compaction !== undefined && { compaction: body.compaction ?? undefined }),
      ...(body.progressiveTools !== undefined && { progressiveTools: body.progressiveTools ?? undefined }),
      ...(body.outputStorage !== undefined && { outputStorage: body.outputStorage ?? undefined }),
      ...(body.connectorTools !== undefined && { connectorTools: normalizeConnectorTools(body.connectorTools) }),
      ...(body.voiceReplies !== undefined && { voiceReplies: body.voiceReplies }),
      ...(body.voice !== undefined && { voice: body.voice && (body.voice.gender || body.voice.name) ? body.voice : undefined }),
      ...(body.voiceCall !== undefined && { voiceCall: body.voiceCall ?? undefined }),
      ...(body.imageModel !== undefined && { imageModel: body.imageModel?.trim() || undefined }),
      ...(body.learning !== undefined && { learning: body.learning }),
      ...(body.drive !== undefined && { drive: body.drive }),
      ...(body.maxTurns !== undefined && { maxTurns: body.maxTurns }),
      ...(body.maxConcurrency !== undefined && { maxConcurrency: body.maxConcurrency }),
      ...(body.runtime !== undefined && { runtime: body.runtime }),
      ...(body.loops !== undefined && { loops: body.loops }),
      ...(body.pipeline !== undefined && { pipeline: body.pipeline }),
      ...(body.browserProfile !== undefined && { browserProfile: body.browserProfile }),
      ...(body.browserEgress !== undefined && { browserEgress: body.browserEgress }),
      ...(body.browserHeaded !== undefined && { browserHeaded: body.browserHeaded }),
      // null or [] clears the list (the field goes: only "host" and its default)
      ...(body.computers !== undefined && { computers: body.computers?.length ? body.computers : undefined }),
      // "" clears it (back to this server)
      ...(body.defaultComputer !== undefined && { defaultComputer: body.defaultComputer || undefined }),
      // "polpo" or null: back to Polpo's own engine
      ...(body.engine !== undefined && { engine: body.engine && body.engine !== "polpo" ? body.engine : undefined }),
      // null clears it (back to its own engine)
      ...(body.engineProfile !== undefined && { engineProfile: body.engineProfile ?? undefined }),
      ...(body.disabled !== undefined && { disabled: body.disabled || undefined }),
      ...(body.emailAllowedDomains !== undefined && { emailAllowedDomains: body.emailAllowedDomains }),
      // null or []: no channel (no send_notification)
      ...(body.notifyChannels !== undefined && { notifyChannels: normalizeAgentNotifyChannels(body.notifyChannels) }),
      ...(body.notifyRateLimit !== undefined && { notifyRateLimit: body.notifyRateLimit ?? undefined }),
      ...(body.identity && { identity: { ...(identityBase ?? {}), ...body.identity } }),
      ...(body.team !== undefined && { team: body.team }),
    };

    let versioning: Record<string, unknown> | undefined;
    try {
      if (deps.versions && !existing.volatile) {
        // draft → (publish) → (deploy): the flags, else settings.agents.versioning.autoDeployApiUpdates
        const mode = updateMode(deps, body);
        const result = await deps.versions.update(name, updates, {
          actor: deps.versions.actor(c), mode,
          ...(body.bump ? { bump: body.bump } : {}), ...(body.version ? { version: body.version } : {}), ...(body.note ? { note: body.note } : {}),
          ...(body.wait ? { gateWaitMs: DEPLOY_GATE_MAX_WAIT_MS } : {}),
        });
        const gate = result.deploy?.gate;
        versioning = {
          mode, draftChanged: result.draftChanged,
          ...(result.published ? { published: { version: result.published.version, bump: result.published.bump, changedFields: result.published.changes.map((ch: { field: string }) => ch.field) } } : {}),
          ...(result.deployed ? { deployed: result.deployed } : {}),
          // the agent's required suites decide the deploy: pending ("in verifica") or blocked → published, not deployed
          ...(result.deploy ? { deployStatus: result.deploy.status, deployMessage: result.deploy.message } : {}),
          ...(gate ? { gate: { id: gate.id, status: gate.status, version: gate.version, progress: gate.progress, failed: deployGateFailures(gate), suites: gate.suites.map((s: any) => ({ suiteId: s.suiteId, suiteName: s.suiteName, status: s.status, runId: s.runId, reasons: s.reasons })) } } : {}),
          ...(result.deploy && result.deploy.status !== "deployed" && result.published ? { warning: `Published as ${result.published.version} but not deployed: ${result.deploy.message}` } : {}),
          ...(result.check ? { check: { id: result.check.id, status: result.check.status, version: result.check.version } } : {}),
        };
      } else {
        await deps.updateAgent(name, updates);
      }
    } catch (err) {
      return versionErrorResponse(c, err);
    }

    const updated = (await deps.getAgents()).find(a => a.name === name);
    const state = updated ? await versionState(deps, updated) : undefined;
    const warnings = body.notifyChannels !== undefined ? notifyWarnings(deps, body.notifyChannels) : [];
    return c.json({ ok: true, data: updated ? { ...redactAgentConfig(updated), ...(state ? { versioning: { ...state, ...versioning } } : {}), ...(warnings.length ? { warnings } : {}) } : null }, 200);
  });

  // GET /agents/lines — the org chart and the communication lines between agents
  const getLinesRoute = createRoute({
    method: "get",
    path: "/lines",
    tags: ["Agents"],
    summary: "Org chart and communication lines",
    description: "Every agent's communication lines (mode, manager, direct reports, extra agents, who it can reach) and the directed edges "
      + "between agents (from may talk to to). `unrestricted`: agents with no lines set (from before the lines): they talk to anyone. Polpo talks to every agent.",
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({
          agents: z.array(z.object({
            agent: z.string(), mode: z.enum(["org", "list", "anyone", "none"]), explicit: z.boolean(), manager: z.string().optional(),
            reports: z.array(z.string()), agents: z.array(z.string()), acceptFrom: z.enum(["anyone", "lines"]), reachable: z.array(z.string()),
          })),
          edges: z.array(z.object({ from: z.string(), to: z.string(), kind: z.enum(["manager", "report", "extra", "open"]) })),
          unrestricted: z.array(z.string()),
        }) }) } },
        description: "The team's lines",
      },
    },
  });

  app.openapi(getLinesRoute, async (c) => {
    const deps = getDeps();
    const agents = (await deps.getAgents()).filter((a) => !a.volatile);
    return c.json({ ok: true, data: agentLinesChart(agents) }, 200);
  });

  // GET /agents/:name — single agent detail (registered after static routes to avoid conflicts)
  const getAgentRoute = createRoute({
    method: "get",
    path: "/{name}",
    tags: ["Agents"],
    summary: "Get agent",
    description: "The agent as production runs it, with `versioning` (production version, latest, draft state). `view=draft`: its draft (working copy) instead, as the dashboard edits it.",
    request: {
      params: z.object({ name: z.string() }),
      query: z.object({ view: z.enum(["production", "draft"]).optional() }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
        description: "Agent detail",
      },
      404: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string(), code: z.string() }) } },
        description: "Agent not found",
      },
    },
  });

  app.openapi(getAgentRoute, async (c) => {
    const deps = getDeps();
    const { name } = c.req.valid("param");
    const { view } = c.req.valid("query");
    let agent = (await deps.getAgents()).find(a => a.name === name);
    if (!agent) {
      return c.json({ ok: false, error: "Agent not found", code: "NOT_FOUND" }, 404);
    }
    // the production config (or the draft's), with its version, the pointers and the draft's state
    const versioning = await versionState(deps, agent);
    if (view === "draft" && versioning && deps.versions) {
      const { config } = await deps.versions.versioning().draftConfig(name);
      // the draft's versioned fields over the agent's own (name, createdAt, mission fields)
      const own = Object.fromEntries(Object.entries(agent).filter(([k]) => AGENT_FIELD_CLASSIFICATION[k as keyof typeof AGENT_FIELD_CLASSIFICATION] !== "versioned"));
      agent = { ...own, ...config, name };
    }
    return c.json({ ok: true, data: { ...redactAgentConfig(agent), ...(versioning ? { versioning: { ...versioning, ...(view === "draft" ? { view: "draft" } : {}) } } : {}) } }, 200);
  });

  // ── POST /agents/:name/avatar — upload agent avatar ──
  app.post("/:name/avatar", async (c) => {
    const deps = getDeps();
    const name = c.req.param("name");
    const agent = (await deps.getAgents()).find(a => a.name === name);
    if (!agent) return c.json({ ok: false, error: "Agent not found" }, 404);

    const body = await c.req.parseBody();
    const file = body["file"];
    if (!file || !(file instanceof File)) {
      return c.json({ ok: false, error: "Missing file upload (field: file)" }, 400);
    }

    // Validate image type
    const allowed = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"]);
    if (!allowed.has(file.type)) {
      return c.json({ ok: false, error: `Unsupported image type: ${file.type}. Allowed: png, jpg, webp, gif, svg` }, 400);
    }

    // Save to .polpo/avatars/<name>.<ext>
    const polpoDir = deps.polpoDir;
    const avatarsDir = join(polpoDir, "avatars");
    const fs = deps.fs;
    if (!fs) return c.json({ ok: false, error: "Filesystem not available" }, 501);

    await fs.mkdir(avatarsDir);

    const ext = extname(file.name || "avatar.png") || ".png";
    const filename = `${name}${ext}`;
    const avatarPath = join(avatarsDir, filename);
    const relativePath = `.polpo/avatars/${filename}`;

    // The image's bytes as they are: a text write would store base64 text, not a picture.
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!fs.writeFileBuffer) return c.json({ ok: false, error: "This filesystem cannot store binary files" }, 501);
    await fs.writeFileBuffer(avatarPath, bytes);

    // Update agent identity with avatar path (a versioned change: the same rules as PATCH)
    const identity = { ...(agent.identity ?? {}), avatar: relativePath };
    if (deps.versions && !agent.volatile) {
      await deps.versions.update(name, { identity }, { actor: deps.versions.actor(c), mode: updateMode(deps, {}), note: "Avatar changed" });
    } else {
      await deps.updateAgent(name, { identity });
    }

    return c.json({ ok: true, data: { avatar: relativePath } }, 200);
  });

  // ── DELETE /agents/:name/avatar — remove agent avatar ──
  app.delete("/:name/avatar", async (c) => {
    const deps = getDeps();
    const name = c.req.param("name");
    const agent = (await deps.getAgents()).find(a => a.name === name);
    if (!agent) return c.json({ ok: false, error: "Agent not found" }, 404);

    if (agent.identity?.avatar) {
      const identity = { ...agent.identity, avatar: undefined };
      if (deps.versions && !agent.volatile) {
        await deps.versions.update(name, { identity }, { actor: deps.versions.actor(c), mode: updateMode(deps, {}), note: "Avatar removed" });
      } else {
        await deps.updateAgent(name, { identity });
      }
    }

    return c.json({ ok: true }, 200);
  });

  return app;
}
