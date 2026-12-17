import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { portableSkillDescription, portableSkillName, skillPortabilityProblems, yamlScalar } from "../llm/skill-portability.js";
import { harnessSkill } from "../adapters/harness-engine.js";

describe("skills that work on every runtime (Polpo, Claude Code, Codex, OpenCode)", () => {
  it("names: lowercase, single hyphens, at most 64", () => {
    expect(portableSkillName("Weekly_Report v2")).toBe("weekly-report-v2");
    expect(portableSkillName("a--b..c")).toBe("a-b-c");
    expect(portableSkillName("x".repeat(70) + "-y")).toHaveLength(64);
    expect(portableSkillName("---")).toBe("skill");
  });

  it("descriptions: one line, at most 500 characters (Codex skips longer ones)", () => {
    expect(portableSkillDescription("Does X.\n  Use it when Y.")).toBe("Does X. Use it when Y.");
    const long = portableSkillDescription("parola ".repeat(120));
    expect(long.length).toBeLessThanOrEqual(500);
    expect(long.endsWith("…")).toBe(true);
  });

  it("the description reads back unchanged as the YAML the harness writes unquoted", () => {
    for (const d of ["Plain text, with commas", "Note: colons break plain YAML", "#tag first", "- dash first", "yes", "It's fine 'quoted' words", "ends with:"]) {
      const doc = parse(`name: x\ndescription: ${yamlScalar(d)}\n`);
      expect(doc.description).toBe(d);
    }
    expect(yamlScalar("Plain text, with commas")).toBe("Plain text, with commas");
  });

  it("harnessSkill writes a portable name and description", () => {
    const s = harnessSkill({ name: "My_Skill", description: `Use: when ${"a ".repeat(400)}`, content: "body" } as any);
    expect(s.name).toBe("my-skill");
    const doc = parse(`description: ${s.description}\n`);
    expect(doc.description.length).toBeLessThanOrEqual(500);
    expect(doc.description.startsWith("Use: when")).toBe(true);
  });

  it("problems are reported for upload previews and agents' own skills", () => {
    expect(skillPortabilityProblems("ok-name", "short")).toEqual([]);
    expect(skillPortabilityProblems("Bad_Name", "x".repeat(501)).length).toBe(2);
  });
});

describe("chat file tools read the skills' bundled files", () => {
  it("readablePaths opens folders to read/glob/ls, not to write", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createSystemTools } = await import("../tools/system-tools.js");
    const root = mkdtempSync(join(tmpdir(), "skill-read-"));
    const cwd = join(root, "workspace"); mkdirSync(cwd);
    const skills = join(root, ".polpo", "skills", ".production", "s", "references"); mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "a.md"), "# first line");
    const tools = createSystemTools(cwd, ["read", "write"], undefined, undefined, undefined, undefined, undefined, {
      toolOutputDir: join(root, "out"), readablePaths: [join(root, ".polpo", "skills")],
    });
    const read = tools.find((t) => t.name === "read")!;
    const write = tools.find((t) => t.name === "write")!;
    const r: any = await read.execute("1", { path: join(skills, "a.md") } as any);
    expect(JSON.stringify(r.content)).toContain("# first line");
    const w: any = await write.execute("2", { path: join(skills, "b.md"), content: "x" } as any).catch((e: Error) => ({ content: [{ text: e.message }] }));
    expect(JSON.stringify(w.content)).toMatch(/denied|outside/);
  });
});
