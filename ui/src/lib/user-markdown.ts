/**
 * Markdown for what the user typed (chat, agent chats, task directions, rooms): the same renderer
 * as the assistant's replies, with three differences that fit text a person typed:
 *
 * - raw HTML is never rendered: an HTML block or tag stays literal text (`<b>` shows as `<b>`);
 * - a single newline is a line break, as it was in the composer (no need for two spaces);
 * - `@mentions` stay highlighted, outside code and links.
 *
 * Pure mdast/hast transforms, no dependency on the renderer, so they load with it lazily.
 */

interface TreeNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
}

/** remark: raw HTML → literal text, then every "\n" inside text → a hard line break. */
export function remarkUserText() {
  const visit = (node: TreeNode) => {
    if (!node.children) return;
    const next: TreeNode[] = [];
    for (const child of node.children) {
      const literal = child.type === "html" ? { type: "text", value: child.value ?? "" } : child;
      if (literal.type === "text" && literal.value?.includes("\n")) {
        literal.value.split("\n").forEach((part, index) => {
          if (index > 0) next.push({ type: "break" });
          if (part) next.push({ type: "text", value: part });
        });
        continue;
      }
      visit(literal);
      next.push(literal);
    }
    node.children = next;
  };
  return (tree: TreeNode) => visit(tree);
}

const MENTION_RE = /@(?:"[^"]+"|[^\s@]+)/g;
export const USER_MENTION_CLASS = ["font-semibold", "text-secondary-foreground"];
const NO_MENTIONS_IN = new Set(["code", "pre", "a", "button"]);

/** rehype (after sanitizing): wrap `@name` / `@"some name"` in a highlighted span. */
export function rehypeUserMentions() {
  const visit = (node: TreeNode) => {
    if (!node.children || (node.tagName && NO_MENTIONS_IN.has(node.tagName))) return;
    const next: TreeNode[] = [];
    for (const child of node.children) {
      if (child.type !== "text" || !child.value || !child.value.includes("@")) {
        visit(child);
        next.push(child);
        continue;
      }
      const value = child.value;
      let last = 0;
      for (const match of value.matchAll(MENTION_RE)) {
        const index = match.index ?? 0;
        // an e-mail address is not a mention
        if (index > 0 && /[\w.]/.test(value[index - 1])) continue;
        if (index > last) next.push({ type: "text", value: value.slice(last, index) });
        next.push({
          type: "element",
          tagName: "span",
          properties: { className: USER_MENTION_CLASS, dataMention: "" },
          children: [{ type: "text", value: match[0] }],
        });
        last = index + match[0].length;
      }
      if (last < value.length) next.push({ type: "text", value: value.slice(last) });
    }
    node.children = next;
  };
  return (tree: TreeNode) => visit(tree);
}
