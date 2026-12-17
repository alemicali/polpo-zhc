import { describe, expect, it } from "vitest";
import { effectOf, resolveAutonomy, validateAutonomyPolicy, type AutonomyInput } from "@polpo-ai/core/autonomy";

const chat = (extra: Partial<AutonomyInput> = {}): AutonomyInput => ({ context: "chat", ...extra });
const task = (extra: Partial<AutonomyInput> = {}): AutonomyInput => ({ context: "task", ...extra });

describe("effects", () => {
  it("classifies Polpo's tools, connector annotations and verbs", () => {
    expect(effectOf("read").effect).toBe("read");
    expect(effectOf("whatsapp_send")).toMatchObject({ effect: "communicate", reversible: "no" });
    expect(effectOf("browser_autofill").effect).toBe("spend");
    expect(effectOf("bash").effect).toBe("execute");
    expect(effectOf("mcp__gmail__send_email").effect).toBe("communicate");
    expect(effectOf("mcp__gmail__search_threads").effect).toBe("read");
    expect(effectOf("mcp__stripe__create_refund").effect).toBe("spend");
    expect(effectOf("mcp__x__whatever", { readOnlyHint: true }).effect).toBe("read");
    expect(effectOf("mcp__x__whatever", { requiresApproval: true }).effect).toBe("delete");
    expect(effectOf("mcp__x__frobnicate").effect).toBe("execute");
  });
});

describe("defaults reproduce today", () => {
  it("chat: messages to people are previews (ask), the rest runs", () => {
    expect(resolveAutonomy({ tool: "whatsapp_send" }, chat())).toMatchObject({ decision: "ask", source: { layer: "seeded", ruleId: "seed-chat-message-preview" } });
    expect(resolveAutonomy({ tool: "email_send" }, chat()).decision).toBe("ask");
    expect(resolveAutonomy({ tool: "bash" }, chat()).decision).toBe("auto");
    expect(resolveAutonomy({ tool: "mcp__gmail__send_email" }, chat()).decision).toBe("auto");
  });
  it("task: acts alone, hosted MCP tools that need approval still ask", () => {
    expect(resolveAutonomy({ tool: "whatsapp_send" }, task()).decision).toBe("auto");
    expect(resolveAutonomy({ tool: "mcp__x__delete_all" }, task()).decision).toBe("auto");
    expect(resolveAutonomy({ tool: "mcp__printful__create_order" }, task(), { requiresApproval: true }).decision).toBe("ask");
  });
  it("credentials always go to a person", () => {
    expect(resolveAutonomy({ tool: "mcp__x__set_password" }, task()).decision).toBe("ask");
  });
});

describe("levels and cascade", () => {
  const noSeed = { seeded: [] };
  it("the level table decides when no rule does", () => {
    expect(resolveAutonomy({ tool: "bash" }, chat({ ...noSeed, agent: { level: "L1" } })).decision).toBe("ask");
    expect(resolveAutonomy({ tool: "write" }, chat({ ...noSeed, agent: { level: "L0" } })).decision).toBe("deny");
    expect(resolveAutonomy({ tool: "mcp__gmail__send_email", audience: "known" }, task({ ...noSeed, agent: { level: "L3" } })).decision).toBe("ask"); // irreversible: hard limit at L3
    expect(resolveAutonomy({ tool: "mcp__vinted__publish_item" }, task({ ...noSeed, agent: { level: "L4" } })).decision).toBe("notify");
    const r = resolveAutonomy({ tool: "bash" }, chat({ ...noSeed, agent: { level: { chat: "L2" } } }));
    expect(r).toMatchObject({ decision: "auto", level: "L2", source: { layer: "level" } });
    expect(r.reason).toMatch(/Operator/);
  });
  it("a deny from any layer wins over a more specific allow", () => {
    const r = resolveAutonomy({ tool: "mcp__gmail__send_email" }, chat({
      instance: { rules: [{ id: "no-mail", match: { connector: "gmail", effect: ["communicate"] }, decision: "deny", note: "No email from here" }] },
      agent: { rules: [{ id: "mail-ok", match: { tools: ["mcp__gmail__*"] }, decision: "auto" }] },
    }));
    expect(r).toMatchObject({ decision: "deny", reason: "No email from here", source: { layer: "instance", ruleId: "no-mail" } });
  });
  it("the most specific rule decides; thread rules only tighten", () => {
    const agentAsk = { rules: [{ id: "ask-mail", match: { tools: ["mcp__gmail__send*"] }, decision: "ask" as const }] };
    expect(resolveAutonomy({ tool: "mcp__gmail__send_email" }, chat({ agent: agentAsk })).source.ruleId).toBe("ask-mail");
    const loosen = resolveAutonomy({ tool: "mcp__gmail__send_email" }, chat({ agent: agentAsk, thread: [{ id: "t", match: {}, decision: "auto" }] }));
    expect(loosen.decision).toBe("ask");
    const tighten = resolveAutonomy({ tool: "bash" }, chat({ thread: [{ id: "quiet", match: { effect: ["execute"] }, decision: "ask" }] }));
    expect(tighten).toMatchObject({ decision: "ask", source: { layer: "thread", ruleId: "quiet" } });
  });
  it("a level or a ceiling replaces the built-in \"acts alone\" rules", () => {
    expect(resolveAutonomy({ tool: "bash" }, task()).source.ruleId).toBe("seed-task-acts-alone");
    const l1 = resolveAutonomy({ tool: "bash" }, task({ agent: { level: { task: "L1" } } }));
    expect(l1).toMatchObject({ decision: "ask", source: { layer: "level" }, level: "L1" });
    expect(resolveAutonomy({ tool: "mcp__gmail__send_email" }, task({ agent: { level: "L2" } })).decision).toBe("ask");
    expect(resolveAutonomy({ tool: "read" }, task({ agent: { level: "L1" } })).decision).toBe("auto");
    // another context keeps today's behaviour
    expect(resolveAutonomy({ tool: "bash" }, chat({ agent: { level: { task: "L1" } } })).source.ruleId).toBe("seed-chat-acts");
    // an instance ceiling applies to every agent
    expect(resolveAutonomy({ tool: "bash" }, task({ instance: { ceiling: "L1" } })).decision).toBe("ask");
    // chat previews stay
    expect(resolveAutonomy({ tool: "whatsapp_send" }, chat({ agent: { level: "L4" } })).source.ruleId).toBe("seed-chat-message-preview");
  });
  it("ceilings only lower", () => {
    const r = resolveAutonomy({ tool: "bash" }, chat({ instance: { ceiling: "L1" }, agent: { level: "L4" } }));
    expect(r.level).toBe("L1");
    expect(r.decision).toBe("ask");
    expect(r.reason).toMatch(/ceiling L1/);
  });
  it("an approved intent raises an ask up to the ceiling", () => {
    const input = chat({ seeded: [], agent: { level: "L2" }, grants: [{ id: "int_1", decision: "auto", tools: ["mcp__vinted__*"], source: "intent" }] });
    expect(resolveAutonomy({ tool: "mcp__vinted__publish_item" }, input)).toMatchObject({ decision: "auto", source: { layer: "intent", ruleId: "int_1" } });
    expect(resolveAutonomy({ tool: "mcp__vinted__publish_item" }, { ...input, instance: { ceiling: "L1" } }).decision).toBe("ask");
  });
  it("untrusted people get the instance's untrusted ceiling when set", () => {
    expect(resolveAutonomy({ tool: "bash" }, { context: "endpoint", seeded: [] }).decision).toBe("ask"); // L1 default for endpoints
    expect(resolveAutonomy({ tool: "bash" }, { context: "endpoint", instance: { untrustedCeiling: "L0" } }).decision).toBe("deny");
  });
});

describe("validation", () => {
  it("reports bad levels, rules and misplaced fields", () => {
    expect(validateAutonomyPolicy({ level: "L2", rules: [{ id: "a", match: {}, decision: "auto" }] }, "agent")).toEqual([]);
    const bad = validateAutonomyPolicy({ level: "L9", ceiling: "X", rules: [{ id: "a", match: { effect: ["fly"] }, decision: "maybe" }, { id: "a", match: {}, decision: "ask" }] }, "team");
    expect(bad.join("\n")).toMatch(/ceiling must be/);
    expect(bad.join("\n")).toMatch(/level is set on agents only/);
    expect(bad.join("\n")).toMatch(/unknown effect/);
    expect(bad.join("\n")).toMatch(/decision must be/);
    expect(bad.join("\n")).toMatch(/repeated/);
  });
});

describe("harness alignment (docs/autonomy.md §7)", () => {
  it("the built-ins' mode by level and harness; what each built-in does", async () => {
    const { harnessPermissionMode, harnessBuiltinEffect } = await import("@polpo-ai/core/autonomy");
    expect(harnessPermissionMode("L0", "claude-code")).toBe("allow-reads");
    expect(harnessPermissionMode("L1", "codex")).toBe("allow-edits");
    expect(harnessPermissionMode("L2", "opencode")).toBe("allow-edits");
    expect(harnessPermissionMode("L3", "claude-code")).toBe("allow-edits");
    expect(harnessPermissionMode("L4", "opencode")).toBe("allow-edits");
    // Codex cannot ask about its built-ins: L3–L4 run commands alone
    expect(harnessPermissionMode("L3", "codex")).toBe("allow-all");
    expect(harnessBuiltinEffect("Bash").effect).toBe("execute");
    expect(harnessBuiltinEffect("MultiEdit").effect).toBe("write_local");
    expect(harnessBuiltinEffect("apply_patch").effect).toBe("write_local");
    expect(harnessBuiltinEffect("WebFetch").effect).toBe("read");
    expect(harnessBuiltinEffect("grep").effect).toBe("read");
    expect(harnessBuiltinEffect("mcp__x__y").effect).toBe("execute");
  });
});
