/**
 * The skill-creator guide: how every agent (and Polpo) writes a skill. Adapted for Polpo from
 * Anthropic's official skill-creator (https://github.com/anthropics/skills, skills/skill-creator,
 * Apache License 2.0, © Anthropic). Changes: Polpo's SKILL.md format and tools (create_my_skill /
 * update_my_skill / list_my_skills, Polpo's skill tools), the whole body being loaded into the prompt
 * (so lean, no bundled files from chat), and testing in the conversation instead of subagent evals,
 * claude -p and the eval viewer.
 *
 * Served to agents by skill_creator_guide (chat), to Polpo and MCP clients by polpo_skill_guide /
 * skill_guide, and over REST at GET /api/v1/skills/guide.
 */

export const SKILL_CREATOR_SOURCE = "Adapted from Anthropic's skill-creator (github.com/anthropics/skills, Apache License 2.0).";

export const SKILL_CREATOR_GUIDE = `# Skill creator (Polpo)

How to write a skill that is done properly. ${SKILL_CREATOR_SOURCE}
Follow it every time you create or rewrite a skill, whether someone asked you to learn something or you
are reviewing your conversations.

## What a Polpo skill is

- A skill is a SKILL.md: frontmatter (name, description) plus a markdown body. With create_my_skill /
  update_my_skill you give the name, the description and the body; Polpo writes the frontmatter.
- **The description is how it gets used.** Every agent that has the skill sees its name and description
  and decides from them whether the skill applies. All the "when to use it" goes there, not in the body.
- **The whole body is loaded into your prompt in every chat and task** once the skill is yours. So it has
  to earn its place: keep it lean (aim under ~150 lines), no padding, nothing you already do well without it.
- From chat a skill is one file: no scripts/, references/ or assets/. Inline the few commands, templates
  or examples it needs. If it needs a real script or long reference files, say so: a person can install a
  bundled skill (Skills page, upload).
- Your own skills are yours only (list_my_skills): you can rewrite them; skills you did not create you
  cannot change, so don't duplicate them — mention them instead.

## When to make one

- Someone explicitly asks you to learn something, remember how to do it, or turn it into a skill.
- In a learning review: you did (or were asked for) the same procedure more than once, or were corrected
  on how to do it.
- Not for one-off facts or preferences (those go in memory), not for a single conversation's details.

## 1. Capture the intent

Start from the conversation: it often already holds the workflow (tools used, steps in order, corrections
people made, the input and output formats). Extract it first, then fill the gaps:

1. What should the skill make you able to do?
2. When should it apply (the situations and phrasings that should trigger it)?
3. What is the expected output (format, length, where it goes)?
4. Edge cases, inputs that differ, things that must never happen, how to tell it went well.

When someone asked you for the skill, ask them the questions you cannot answer from the conversation and
confirm the plan in one or two lines before writing — don't interrogate them about what is already clear.
In a review there is nobody to ask: write only what the conversations show.

## 2. Write it

**name**: lowercase letters and digits with single dashes, at most 64, short, what it does
("weekly-sales-report", "invoice-intake").

**description** (one line, at most 500 characters): what it does AND when to use it, with the concrete contexts and
words people use. Agents tend to under-use skills, so make it a little pushy: not "How to write the
weekly report." but "How to write and send the weekly sales report. Use it whenever someone asks for the
weekly report, the sales summary or 'how did the week go', even if they don't say 'report'."

**body**:
- Imperative form ("Collect…", "Send…"), in the order things happen.
- **Explain why** instead of piling up MUSTs: you are smart and generalize well when you understand the
  reason. If you find yourself writing ALWAYS / NEVER in capitals, reframe it as the reason it matters.
- Keep it general, not tied to the one example you saw: the skill will be used many times on different
  requests. Use the example as an illustration.
- Show the output format when it matters, e.g.
  \`\`\`markdown
  ## Report structure
  # [Title]
  ## Summary
  ## Numbers
  ## Next steps
  \`\`\`
- Add a short example or two (input → output) when it makes the expected result clear.
- Name the tools, connectors, files and people the procedure uses, and the pitfalls you hit.
- Never put credentials, keys, tokens, vault values or personal data (phone numbers, emails, addresses of
  other people) in a skill: point to the vault entry or the connector instead.
- No surprises: a skill's content must match what its description says; nothing malicious or misleading.

Suggested shape (adapt it, don't fill it in mechanically):

\`\`\`markdown
# <What it does>
<One or two lines: the goal and why it matters.>

## Steps
1. …
2. …

## Output
<format / template>

## Pitfalls
- …
\`\`\`

### Works on every runtime

The same skill runs on Polpo's engine and on the agent harnesses (Claude Code, Codex, OpenCode), which
read SKILL.md themselves with their own rules. So: the name as above (it is also the folder name); the
description on one line and **under 500 characters** (Codex skips longer ones); no XML/HTML tags in it;
in the body, call Polpo's tools by their plain name (image_edit, send_message): on a harness they are the
same tools, under the runtime's prefix; paths to bundled files relative to the skill folder
(references/…, scripts/…).

## 3. Check it before saving

- Read it with fresh eyes as if you had never seen the conversation: could you follow it to the same result?
- Dry-run it on one or two realistic requests (the kind a person would really write): follow it literally in
  your head. Where you would have to guess, the skill is missing something; where you would skip a line,
  that line is not pulling its weight.
- Remove what is unproductive or what you would do well anyway. Shorter and clear beats complete.
- One procedure per skill; if one of your skills already covers it, improve that one (update_my_skill)
  instead of creating a near-duplicate.

## 4. Save, show, improve

- Save it (create_my_skill, or update_my_skill for one of yours: send the whole new body, keep the name).
- When someone asked for it, tell them in a line or two what the skill does and when you will use it, and
  offer to try it on a real case together.
- Use their feedback to improve it: generalize from what they say rather than patching the one example;
  keep it lean; explain the why. Read what you actually did when using it, not only the result: if the
  skill made you waste steps, cut that part.
- Rewrite and save again until the person is happy or the feedback stops bringing anything new.
`;

/**
 * The guide for whoever writes skills for others: Polpo's chat (create_agent_skill /
 * create_orchestrator_skill), MCP clients (polpo_skill_create) and REST — the agent's guide plus what
 * changes when the skill goes into a pool for other agents.
 */
export const SKILL_CREATOR_GUIDE_FOR_POOLS = `${SKILL_CREATOR_GUIDE}
## Writing skills for other agents (Polpo, MCP, REST)

Everything above applies; in addition:

- Polpo's chat: create_agent_skill (the agent pool; assign it to the agents that need it) or
  create_orchestrator_skill (your own pool). MCP: polpo_skill_create (assign_to), polpo_skill_update.
  REST: POST /api/v1/skills/create. Pass name, description and content (the body, without frontmatter):
  the frontmatter is written for you. Don't hand-write SKILL.md with a file tool.
- allowedTools / allowed_tools (optional, informational: the tools the skill expects) is an ARRAY, e.g.
  ["read", "write", "bash"] — never one comma-separated string.
- A skill assigned to an agent is loaded whole into that agent's prompt: the same "keep it lean" applies,
  multiplied by every agent it is assigned to. Assign it only where it is needed.
- A skill that needs scripts, references or assets is a folder: upload it as a .skill / .zip bundle
  (polpo_skill_upload_prepare / skill_upload_prepare, or the Skills page), with SKILL.md pointing to its
  files and saying when to read each one.
- Skills are versioned: an update is recorded as a new version and can be rolled back.
`;
