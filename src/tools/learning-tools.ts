/**
 * Learning tools for an agent chat: set_learning (always), and — unless learning with skills is turned
 * off for the agent — skill_creator_guide / list_my_skills / create_my_skill / update_my_skill (only
 * skills the agent created itself). The agent writes a skill when someone explicitly asks it to learn
 * something, in a learning review, or with a drive; always following the skill-creator guide (Anthropic's,
 * adapted for Polpo): create and update refuse until the guide was read in this turn.
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentConfig, AgentLearningSettings } from "@polpo-ai/core";
import { DEFAULT_LEARNING_EVERY, DEFAULT_LEARNING_IDLE_MINUTES, type LearningManager, type LearningSkillPort } from "../core/learning.js";
import { isSafeSkillName } from "../llm/skills.js";
import { SKILL_CREATOR_GUIDE } from "../llm/skill-creator-guide.js";
import { PORTABLE_SKILL_DESCRIPTION_MAX, PORTABLE_SKILL_NAME } from "../llm/skill-portability.js";

export interface LearningToolContext {
  agent: AgentConfig;
  manager?: LearningManager;
  skills: LearningSkillPort;
  /** Skill names the agent owns (created by it). */
  ownedSkills(): string[];
  /** Create a skill owned by the agent and give it to the agent; returns the SKILL.md written. */
  createOwnedSkill(name: string, description: string, content: string): Promise<string>;
  /** The SKILL.md for this description and body (frontmatter included). */
  skillFile(name: string, description: string, content: string): string;
  updateLearning(settings: AgentLearningSettings): Promise<void>;
}

/** Codex skips a skill whose description is over 500 characters: refuse it here, where it can be rewritten. */
function tooLongDescription(description: string): Result | undefined {
  const n = description.replace(/\s+/g, " ").trim().length;
  return n > PORTABLE_SKILL_DESCRIPTION_MAX
    ? text(`Error: the description is ${n} characters; keep it under ${PORTABLE_SKILL_DESCRIPTION_MAX} (one line) so the skill works on every runtime`)
    : undefined;
}

type Result = { content: { type: "text"; text: string }[]; details: Record<string, unknown> };
const text = (t: string, details: Record<string, unknown> = {}): Result => ({ content: [{ type: "text", text: t }], details });

/** One line for the tool description: the current setting. */
export function describeLearning(settings: AgentLearningSettings | undefined): string {
  if (!settings?.enabled) return "Learning is OFF: you do not review your conversations.";
  return `Learning is ON: every ${settings.everyMessages ?? DEFAULT_LEARNING_EVERY} new messages (or after `
    + `${settings.idleMinutes ?? DEFAULT_LEARNING_IDLE_MINUTES} quiet minutes) you review your conversations and update `
    + `your memory${settings.skills === false ? "" : " and your own skills"}.`;
}

const SetLearningSchema = Type.Object({
  enabled: Type.Boolean({ description: "Turn learning from your conversations on or off" }),
  every_messages: Type.Optional(Type.Number({ minimum: 5, description: `New messages between two reviews (default ${DEFAULT_LEARNING_EVERY})` })),
  idle_minutes: Type.Optional(Type.Number({ minimum: 0, description: `Review after this many quiet minutes (default ${DEFAULT_LEARNING_IDLE_MINUTES}, 0 = never)` })),
  skills: Type.Optional(Type.Boolean({ description: "Also create and update your own skills (default true)" })),
});
const CreateSkillSchema = Type.Object({
  name: Type.String({ description: "Skill name: lowercase letters, digits and dashes (e.g. \"weekly-report\")" }),
  description: Type.String({ description: "One sentence: what the skill is for and when to use it" }),
  content: Type.String({ description: "The procedure, in markdown: steps, commands, pitfalls, examples" }),
});
const UpdateSkillSchema = Type.Object({
  name: Type.String({ description: "One of your own skills (list_my_skills)" }),
  description: Type.String({ description: "One sentence: what the skill is for and when to use it" }),
  content: Type.String({ description: "The whole new procedure, in markdown (replaces the old one)" }),
});

export function createLearningTools(ctx: LearningToolContext): AgentTool<any>[] {
  const { agent } = ctx;
  const tools: AgentTool<any>[] = [{
    name: "set_learning",
    label: "Set learning",
    description: `Turn on or off learning from your conversations (reviewing them every N messages to update your memory and your own skills). ${describeLearning(agent.learning)} `
      + "Change it when someone asks you to learn (or stop learning) from your conversations.",
    parameters: SetLearningSchema,
    async execute(_id, params) {
      const p = params as { enabled: boolean; every_messages?: number; idle_minutes?: number; skills?: boolean };
      const next: AgentLearningSettings = {
        ...agent.learning,
        enabled: p.enabled,
        ...(p.every_messages !== undefined ? { everyMessages: Math.max(5, Math.round(p.every_messages)) } : {}),
        ...(p.idle_minutes !== undefined ? { idleMinutes: Math.max(0, Math.round(p.idle_minutes)) } : {}),
        ...(p.skills !== undefined ? { skills: p.skills } : {}),
      };
      await ctx.updateLearning(next);
      return text(describeLearning(next), { learning: next });
    },
  }];
  // own skills: when someone asks it to learn something, in reviews, with a drive; off only when
  // learning with skills was turned off for the agent (and it has no drive)
  const ownSkills = agent.learning?.skills !== false || !!agent.drive?.enabled;
  if (!ownSkills) return tools;

  // the guide must be read (in this turn) before a skill is written
  let guideRead = false;
  const needGuide = () => guideRead ? undefined
    : text("Error: read skill_creator_guide first and write the skill the way it says, then call this again.");

  tools.push(
    {
      name: "skill_creator_guide",
      label: "Skill creator guide",
      description: "How to write a skill properly (Anthropic's official skill-creator, adapted for Polpo). "
        + "Read it before create_my_skill or update_my_skill and follow it: they refuse until you have.",
      parameters: Type.Object({}),
      async execute() {
        guideRead = true;
        return text(SKILL_CREATOR_GUIDE);
      },
    },
    {
      name: "list_my_skills",
      label: "List my skills",
      description: "The skills you created yourself (you may update these), before creating or updating one.",
      parameters: Type.Object({}),
      async execute() {
        const owned = ctx.ownedSkills();
        if (!owned.length) return text("You have not created any skill yet.");
        return text(owned.map((name) => {
          const file = ctx.skills.read(name) ?? "";
          const description = /^description:\s*(.+)$/m.exec(file)?.[1] ?? "";
          return `- ${name}: ${description}`;
        }).join("\n"));
      },
    },
    {
      name: "create_my_skill",
      label: "Create my skill",
      description: "Save a procedure as a skill of yours (it joins your skills; you can update it later). Only when someone "
        + "explicitly asks you to learn something or turn it into a skill, in a learning review, or for your drive. "
        + "Read skill_creator_guide first and follow it.",
      parameters: CreateSkillSchema,
      async execute(_id, params) {
        const p = params as { name: string; description: string; content: string };
        const refused = needGuide();
        if (refused) return refused;
        if (!isSafeSkillName(p.name) || !PORTABLE_SKILL_NAME.test(p.name) || p.name.length > 64) return text("Error: the name must be lowercase letters and digits with single dashes, at most 64 (e.g. weekly-report)");
        const tooLong = tooLongDescription(p.description);
        if (tooLong) return tooLong;
        if (ctx.skills.read(p.name) !== undefined) return text(`Error: a skill "${p.name}" already exists; pick another name or update your own`);
        const written = await ctx.createOwnedSkill(p.name, p.description.replace(/\s+/g, " ").trim(), p.content);
        ctx.manager?.recordSkillChange(agent.name, "skill-created", p.name, "", written);
        return text(`Skill "${p.name}" created and added to your skills.`);
      },
    },
    {
      name: "update_my_skill",
      label: "Update my skill",
      description: "Rewrite one of your own skills (those you created) with what you learned. Read skill_creator_guide first and follow it.",
      parameters: UpdateSkillSchema,
      async execute(_id, params) {
        const p = params as { name: string; description: string; content: string };
        const refused = needGuide();
        if (refused) return refused;
        if (!ctx.ownedSkills().includes(p.name)) return text(`Error: "${p.name}" is not one of your own skills (list_my_skills)`);
        const tooLong = tooLongDescription(p.description);
        if (tooLong) return tooLong;
        const before = ctx.skills.read(p.name) ?? "";
        const after = ctx.skillFile(p.name, p.description.replace(/\s+/g, " ").trim(), p.content);
        if (after === before) return text("Nothing changed.");
        ctx.skills.write(p.name, after);
        ctx.manager?.recordSkillChange(agent.name, "skill-updated", p.name, before, after);
        return text(`Skill "${p.name}" updated.`);
      },
    },
  );
  return tools;
}
