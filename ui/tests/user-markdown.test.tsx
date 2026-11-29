import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ChatUserBubble } from "../src/components/chat/chat-message-parts";
import { rehypeUserMentions, remarkUserText } from "../src/lib/user-markdown";

describe("the user-text transforms", () => {
  test("raw HTML stays literal text and a newline is a line break", () => {
    const tree = {
      type: "root",
      children: [
        { type: "paragraph", children: [{ type: "text", value: "first\nsecond" }, { type: "html", value: "<b>" }] },
        { type: "html", value: "<script>alert(1)</script>" },
        { type: "code", value: "a\nb" },
      ],
    };
    remarkUserText()(tree);
    expect(tree.children[0]!.children).toEqual([
      { type: "text", value: "first" },
      { type: "break" },
      { type: "text", value: "second" },
      { type: "text", value: "<b>" },
    ]);
    expect(tree.children[1]).toEqual({ type: "text", value: "<script>alert(1)</script>" });
    // code keeps its own newlines
    expect(tree.children[2]).toEqual({ type: "code", value: "a\nb" });
  });

  test("@mentions are wrapped, not inside code or links, and an e-mail is not one", () => {
    const tree = {
      type: "root",
      children: [
        { type: "element", tagName: "p", children: [{ type: "text", value: "ask @coder and @\"Data team\", mail a@b.co" }] },
        { type: "element", tagName: "code", children: [{ type: "text", value: "@coder" }] },
        { type: "element", tagName: "a", children: [{ type: "text", value: "@coder" }] },
      ],
    };
    rehypeUserMentions()(tree);
    const p = tree.children[0]!.children!;
    const mentions = p.filter((n) => n.type === "element").map((n) => (n as { children: { value: string }[] }).children[0]!.value);
    expect(mentions).toEqual(["@coder", "@\"Data team\""]);
    expect(p.map((n) => ("value" in n ? n.value : (n as { children: { value: string }[] }).children[0]!.value)).join("")).toBe("ask @coder and @\"Data team\", mail a@b.co");
    expect(tree.children[1]!.children).toEqual([{ type: "text", value: "@coder" }]);
    expect(tree.children[2]!.children).toEqual([{ type: "text", value: "@coder" }]);
  });
});

describe("the user's bubble renders Markdown", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  /** Let the lazily loaded renderer settle inside act(), up to a deadline. */
  async function until(ready: () => boolean, timeoutMs = 25_000) {
    const deadline = Date.now() + timeoutMs;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the Markdown renderer");
      await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
    }
  }

  async function renderBubble(text: string) {
    await act(async () => root.render(<ChatUserBubble text={text} />));
    // the renderer loads lazily, as for the assistant's replies
    await until(() => !!container.querySelector("[data-testid=chat-user-bubble] [data-streamdown], [data-testid=chat-user-bubble] p"));
    return container.querySelector("[data-testid=chat-user-bubble]")!;
  }

  test("bold, lists, inline code, links, line breaks and mentions", async () => {
    const bubble = await renderBubble("Please **fix** the `build`\nthen ping @coder\n\n- one\n- two\n\nSee [docs](https://example.com)");
    expect(bubble.querySelector("[data-streamdown=strong]")?.textContent).toBe("fix");
    expect(bubble.querySelector("[data-streamdown=inline-code]")?.textContent).toBe("build");
    expect(bubble.querySelectorAll("br").length).toBeGreaterThanOrEqual(1);
    expect(Array.from(bubble.querySelectorAll("li")).map((li) => li.textContent)).toEqual(["one", "two"]);
    expect(bubble.querySelector("[data-streamdown=link]")?.textContent).toBe("docs");
    expect(bubble.querySelector("[data-mention]")?.textContent).toBe("@coder");
    expect(bubble.textContent).not.toContain("**");
  }, 30_000);

  test("a fenced code block renders as a code block", async () => {
    const bubble = await renderBubble("Run this:\n\n```bash\npnpm test\n```");
    await until(() => !!bubble.querySelector("[data-streamdown=code-block]"));
    expect(bubble.querySelector("[data-streamdown=code-block]")!.textContent).toContain("pnpm test");
  }, 30_000);

  test("HTML the user typed is shown as text, never rendered", async () => {
    const bubble = await renderBubble("hello <b>bold</b> <img src=x onerror=alert(1)>\n\n<script>alert(1)</script>");
    expect(bubble.querySelector("b")).toBeNull();
    expect(bubble.querySelector("img")).toBeNull();
    expect(bubble.querySelector("script")).toBeNull();
    expect(bubble.textContent).toContain("<b>bold</b>");
    expect(bubble.textContent).toContain("<script>alert(1)</script>");
  }, 30_000);
});
