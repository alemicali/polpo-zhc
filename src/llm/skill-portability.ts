/**
 * A skill that works on every runtime Polpo runs agents on: its own engine and the agent harnesses
 * (Claude Code, Codex, OpenCode), which read SKILL.md themselves. The strictest common rules:
 *
 * - name: 1–64 lowercase letters and digits with single hyphens (OpenCode, Claude Code, the Agent
 *   Skills spec), the same as the folder it is written to;
 * - description: one line, at most 500 characters (Codex skips a skill over 500; the others take 1024),
 *   and valid as a YAML value (the harness writes `description: <value>` unquoted).
 */

export const PORTABLE_SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const PORTABLE_SKILL_NAME_MAX = 64;
export const PORTABLE_SKILL_DESCRIPTION_MAX = 500;

/** The name as every runtime accepts it (lowercase, single hyphens, ≤ 64). */
export function portableSkillName(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, PORTABLE_SKILL_NAME_MAX).replace(/-+$/g, "");
  return s || "skill";
}

/** One line, at most 500 characters (cut at a word, with "…"). */
export function portableSkillDescription(description: string): string {
  const line = description.replace(/\s+/g, " ").trim();
  if (line.length <= PORTABLE_SKILL_DESCRIPTION_MAX) return line;
  const cut = line.slice(0, PORTABLE_SKILL_DESCRIPTION_MAX - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > PORTABLE_SKILL_DESCRIPTION_MAX * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.—-]+$/, "")}…`;
}

/** The value as YAML reads it back unchanged: plain when safe, else a double-quoted (JSON) string. */
export function yamlScalar(value: string): string {
  const plainUnsafe = /^[\s\-?:,[\]{}#&*!|>'"%@`]|[\s:]$|: | #|[\n\r\t]/.test(value)
    || /^(true|false|yes|no|on|off|null|~|[-+]?[\d.]+(e[-+]?\d+)?)$/i.test(value);
  return plainUnsafe ? JSON.stringify(value) : value;
}

/** What keeps a skill from working everywhere (empty when portable). */
export function skillPortabilityProblems(name: string, description: string): string[] {
  const problems: string[] = [];
  if (!PORTABLE_SKILL_NAME.test(name) || name.length > PORTABLE_SKILL_NAME_MAX) {
    problems.push(`The name "${name}" is not lowercase letters and digits with single hyphens (at most ${PORTABLE_SKILL_NAME_MAX}): OpenCode and Claude Code need that`);
  }
  const line = description.replace(/\s+/g, " ").trim();
  if (line.length > PORTABLE_SKILL_DESCRIPTION_MAX) {
    problems.push(`The description is ${line.length} characters: Codex skips skills over ${PORTABLE_SKILL_DESCRIPTION_MAX} (Polpo shortens it there); keep it under ${PORTABLE_SKILL_DESCRIPTION_MAX}`);
  }
  if (/[\n\r]/.test(description.trim())) problems.push("The description has line breaks: keep it on one line");
  return problems;
}
