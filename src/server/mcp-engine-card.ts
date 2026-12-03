/**
 * The engines card (MCP App, widgets/engine-card): the engine profiles (harness, gateway, model, who
 * uses each, healthy / unhealthy, disabled by its safety switch with its paused tasks) and the model gateways (kind, the key's vault status — never the
 * key — and the monthly budget), built from GET /api/v1/engines. The text form is what hosts without
 * apps (and the model) read.
 */
import type { CardAppearance } from "./mcp-server/card-appearance.js";

export interface EngineCardProfile {
  id: string; label?: string; harness: string; gateway?: string; model?: string; effort?: string; computers?: string[];
  derived: boolean; isDefault: boolean; problem?: string; agents: string[]; missions: number; tasks: number;
  /** The safety switch is off: new runs naming it are paused. */
  disabled?: boolean;
  /** Tasks paused because it is disabled. */
  pausedTasks?: number;
}
export interface EngineCardGateway {
  id: string; label?: string; kind: string; source: string; derived: boolean; provider?: string;
  credential?: { status: string; owner: string; service: string };
  budget?: { spentUsd: number; monthlyUsd: number; percent: number; holdsNew: boolean };
  profiles: string[];
}
export interface EngineCard {
  kind: "engines";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  profiles: EngineCardProfile[];
  gateways: EngineCardGateway[];
  defaultProfile?: string;
  warnings: string[];
  link?: string;
  appearance?: CardAppearance;
}

export interface EngineCardInput {
  gateways: Array<{
    id: string; label?: string; kind: string; source: string; origin: "settings" | "derived"; provider?: string; profiles: string[];
    credential?: { status: string; owner: string; service: string }; budgetStatus?: { spentUsd: number; monthlyUsd: number; percent: number; holdsNew: boolean };
  }>;
  profiles: Array<{
    id: string; label?: string; harness: string; gateway?: string; model?: string; params?: { effort?: string }; computers?: string[]; origin: "settings" | "derived";
    problem?: string; usage: { agents: string[]; missions: unknown[]; tasks: unknown[]; default: boolean };
    enabled?: boolean; pausedTasks?: number;
  }>;
  defaultProfile?: string;
  warnings: string[];
}

export function buildEngineCard(i: EngineCardInput & { key: { createdAt: number; seq: number }; link?: string; derived?: boolean }): EngineCard {
  // settings entries and the derived ones in use first; the rest of the derived ones only on request
  const profiles = i.profiles
    .filter((p) => i.derived || p.origin === "settings" || p.usage.agents.length || p.usage.missions.length || p.usage.tasks.length || p.usage.default)
    .map((p): EngineCardProfile => ({
      id: p.id, harness: p.harness, derived: p.origin === "derived", isDefault: p.id === i.defaultProfile || p.usage.default,
      agents: [...p.usage.agents], missions: p.usage.missions.length, tasks: p.usage.tasks.length,
      ...(p.label ? { label: p.label } : {}), ...(p.gateway ? { gateway: p.gateway } : {}), ...(p.model ? { model: p.model } : {}),
      ...(p.params?.effort ? { effort: p.params.effort } : {}), ...(p.computers?.length ? { computers: [...p.computers] } : {}), ...(p.problem ? { problem: p.problem } : {}),
      ...(p.enabled === false ? { disabled: true } : {}), ...(p.pausedTasks ? { pausedTasks: p.pausedTasks } : {}),
    }));
  const used = new Set(profiles.map((p) => p.gateway).filter(Boolean));
  const gateways = i.gateways
    .filter((g) => i.derived || g.origin === "settings" || used.has(g.id))
    .map((g): EngineCardGateway => ({
      id: g.id, kind: g.kind, source: g.source, derived: g.origin === "derived", profiles: [...g.profiles],
      ...(g.label ? { label: g.label } : {}), ...(g.provider ? { provider: g.provider } : {}),
      ...(g.credential ? { credential: { ...g.credential } } : {}),
      ...(g.budgetStatus ? { budget: { spentUsd: g.budgetStatus.spentUsd, monthlyUsd: g.budgetStatus.monthlyUsd, percent: g.budgetStatus.percent, holdsNew: g.budgetStatus.holdsNew } } : {}),
    }));
  return {
    kind: "engines", key: i.key, generatedAt: new Date().toISOString(), profiles, gateways,
    ...(i.defaultProfile ? { defaultProfile: i.defaultProfile } : {}), warnings: [...i.warnings], ...(i.link ? { link: i.link } : {}),
  };
}

const HARNESS: Record<string, string> = { polpo: "Polpo", "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", cli: "CLI" };

export function engineCardText(c: EngineCard): string {
  return [
    `Engine profiles (${c.profiles.length})${c.defaultProfile ? `, default ${c.defaultProfile}` : ""}:`,
    ...c.profiles.map((p) => `- ${p.label ?? p.id}${p.label ? ` [${p.id}]` : ""}: ${HARNESS[p.harness] ?? p.harness}${p.gateway ? ` via ${p.gateway}` : ""}${p.model ? ` · ${p.model}` : ""}${p.effort ? ` · effort ${p.effort}` : ""}`
      + `${p.derived ? " (derived)" : ""}${p.disabled ? ` — disabled (new runs paused${p.pausedTasks ? `, ${p.pausedTasks} paused tasks` : ""})` : ""}${p.problem ? ` — unhealthy: ${p.problem}` : ""}${p.agents.length ? ` · agents ${p.agents.join(", ")}` : ""}${p.missions ? ` · ${p.missions} missions` : ""}${p.tasks ? ` · ${p.tasks} open tasks` : ""}`),
    `Gateways (${c.gateways.length}):`,
    ...c.gateways.map((g) => `- ${g.label ?? g.id}${g.label ? ` [${g.id}]` : ""}: ${g.kind}${g.provider ? ` ${g.provider}` : ""}${g.derived ? ` (derived from ${g.source})` : ""}`
      + `${g.credential ? ` · key ${g.credential.owner}/${g.credential.service} ${g.credential.status}` : ""}`
      + `${g.budget ? ` · $${g.budget.spentUsd.toFixed(2)} of $${g.budget.monthlyUsd} this month (${g.budget.percent}%${g.budget.holdsNew ? ", new runs held" : ""})` : ""}`),
    ...(c.warnings.length ? [`Warnings: ${c.warnings.join("; ")}`] : []),
    ...(c.link ? [`Dashboard: ${c.link}`] : []),
  ].join("\n");
}
