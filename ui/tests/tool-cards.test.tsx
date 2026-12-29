import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ToolCallGroup, ToolInvocation } from "../src/components/ai-elements/tool";
import { describeTool, type ToolCallInfo } from "../src/components/ai-elements/tool-summary";
import {
  browserContexts,
  fileInfoOf,
  producedImagesOf,
  refNameIn,
  shellExitOf,
  toolKind,
  webResultsOf,
} from "../src/components/ai-elements/tool-kinds";
import { ToolBrowserContext } from "../src/components/ai-elements/tool-context";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "../src/components/ai-elements/reasoning";
import { AssistantSegments } from "../src/components/chat/chat-message-parts";
import { buildTaskTranscript } from "../src/lib/task-transcript";
import { TooltipProvider } from "../src/components/ui/tooltip";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const render = (node: React.ReactNode) => act(async () => root.render(<TooltipProvider>{node}</TooltipProvider>));
const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
const qa = (sel: string) => Array.from(container.querySelectorAll(sel)) as HTMLElement[];
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });
const line = () => q("[data-testid=tool-call-line]")!.textContent;

const tool = (over: Partial<ToolCallInfo>): ToolCallInfo => ({ id: "t1", name: "read", state: "completed", ...over });

// Shapes taken from real run logs (browser results carry a lifecycle block, paths are project-relative)
const lifecycle = { lifecycle: { launched: false, reused: true } };
const snapshot = tool({
  id: "snap",
  name: "browser_snapshot",
  arguments: { compact: true },
  result: JSON.stringify({ ...lifecycle, origin: "https://jekyll.example.it/", refs: { e1: { name: "Vai al contenuto", role: "link" }, e12: { name: "Accedi", role: "button" }, e13: { role: "textbox", name: "Cerca" } } }, null, 2),
});
const navigate = tool({
  id: "nav",
  name: "browser_navigate",
  arguments: { url: "https://www.jekyll.example.it/menu" },
  result: JSON.stringify({ ...lifecycle, title: "Jekyll Pub · Ristopub a Trapani", url: "https://www.jekyll.example.it/menu" }, null, 2),
});
const screenshot = tool({
  id: "shot",
  name: "browser_screenshot",
  arguments: { path: ".polpo/output/abc/home-desktop.png" },
  result: JSON.stringify({ ...lifecycle, path: ".polpo/output/abc/home-desktop.png" }, null, 2),
});

describe("tool kinds", () => {
  test("names map to the kind a person recognises; unknown tools stay generic", () => {
    expect(toolKind("browser_click")).toBe("browser");
    expect(toolKind("image_generate")).toBe("image");
    expect(toolKind("fileChange")).toBe("file");
    expect(toolKind("Bash")).toBe("shell");
    expect(toolKind("run_with_vault")).toBe("shell");
    expect(toolKind("mcp__codex_apps__search_service.web_run")).toBe("search");
    expect(toolKind("webSearch")).toBe("search");
    expect(toolKind("ask_agent")).toBe("agent");
    expect(toolKind("data_sql")).toBe("data");
    expect(toolKind("decide")).toBe("decide");
    expect(toolKind("register_outcome")).toBe("outcome");
    expect(toolKind("get_status")).toBe("generic");
  });

  test("a snapshot ref reads as the element's name", () => {
    expect(refNameIn(snapshot.result, "@e12")).toBe("Accedi");
    expect(refNameIn(snapshot.result, "e13")).toBe("Cerca");
    expect(refNameIn(snapshot.result, ".consent-close")).toBeUndefined();
    expect(refNameIn(snapshot.result, "@e99")).toBeUndefined();
  });

  test("browser calls know the page they ran on and the element they touched", () => {
    const click = tool({ id: "click", name: "browser_click", arguments: { selector: "@e12" } });
    const fill = tool({ id: "fill", name: "browser_fill", arguments: { selector: "@e13", text: "pizza" } });
    const ctx = browserContexts([navigate, snapshot, click, fill, screenshot]);
    expect(describeTool(click, ctx.get("click")).text).toBe("Clicked · «Accedi»");
    expect(describeTool(fill, ctx.get("fill")).text).toBe("Typed into · «Cerca»");
    expect(describeTool(screenshot, ctx.get("shot")).text).toBe("Took a screenshot · jekyll.example.it");
    expect(describeTool(navigate).text).toBe("Opened · jekyll.example.it");
    // a CSS selector is shown as it is; a ref without a snapshot is "an element"
    expect(describeTool(tool({ name: "browser_click", arguments: { selector: ".consent-close" } })).text).toBe("Clicked · .consent-close");
    expect(describeTool(tool({ name: "browser_click", arguments: { selector: "@e4" } })).text).toBe("Clicked · an element");
    expect(describeTool(tool({ name: "browser_press", state: "calling", arguments: { key: "Enter" } })).text).toBe("Pressing · Enter");
  });

  test("other kinds read as a sentence too", () => {
    expect(describeTool(tool({ name: "image_generate", arguments: { prompt: "A red bike", path: "bike.png" } })).text).toBe("Generated image · A red bike");
    expect(describeTool(tool({ name: "run_with_vault", arguments: { command: "node api.mjs sources" } })).text).toBe("Ran with vault secrets · node api.mjs sources");
    expect(describeTool(tool({ name: "data_sql", arguments: { sql: "SELECT 1\nFROM x" } })).text).toBe("Queried data · SELECT 1 FROM x");
    expect(describeTool(tool({ name: "data_transaction", arguments: { statements: [{ sql: "a" }, { sql: "b" }] } })).text).toBe("Updated data · 2 statements");
    expect(describeTool(tool({ name: "register_outcome", arguments: { label: "QA report" } })).text).toBe("Registered outcome · QA report");
    expect(describeTool(tool({ name: "mcp__codex_apps__search_service.web_run", arguments: { system2_search_query: [{ q: "polpo" }, { q: "agents" }] } })).text).toBe("Searched the web for “polpo (+1)”");
    expect(describeTool(tool({ name: "ask_agent", arguments: { agent: "foreman", question: "?" } })).text).toBe("Asked · foreman");
    expect(describeTool(tool({ name: "fileChange", arguments: { event: "modify", path: "src/a.ts" } })).text).toBe("Changed file · src/a.ts");
    expect(describeTool(tool({
      name: "decide",
      result: "- a1: Shops (0.37) — uncertain\n- a2: Pharmacies (0.99)\n(model · $0.0002)\n\n[{\"name\":\"a1\"}]",
    })).text).toBe("Decided · 2 items, 1 uncertain");
  });

  test("results are read for what they carry", () => {
    expect(producedImagesOf(tool({ name: "image_generate", arguments: { path: "a.png" }, result: "Image saved: out/a.png (12.0 KB, 1024x1024)\nImage saved: out/a-2.png (11 KB)\nModel: x" }))).toEqual(["out/a.png", "out/a-2.png"]);
    expect(shellExitOf(tool({ name: "bash", result: "Exit code: 2\nboom" }))).toBe(2);
    expect(shellExitOf(tool({ name: "bash", result: "Error: the command timed out after 2 min" }))).toBe("timeout");
    expect(shellExitOf(tool({ name: "bash", result: "12 passed" }))).toBeUndefined();
    const edit = fileInfoOf(tool({ name: "edit", arguments: { filePath: "src/a.ts", oldString: "a\nb", newString: "c" } }))!;
    expect(edit).toMatchObject({ name: "a.ts", removed: 2, added: 1, diff: "-a\n-b\n+c" });
    // lines both sides share are context, not change
    expect(fileInfoOf(tool({ name: "edit", arguments: { path: "b.ts", oldString: "x = {", newString: "y = 1;\n\nx = {" } }))!)
      .toMatchObject({ removed: 0, added: 2, diff: "+y = 1;\n+\n x = {" });
    expect(fileInfoOf(tool({ name: "read", arguments: { filePath: "x.ts" }, result: "<path>/x.ts</path>\n<content>\n1: a\n2: b\n3: c\n</content>" }))!.lines).toBe(3);
    // Claude Code's web search (JSON) and Polpo's (a numbered list)
    expect(webResultsOf(tool({ name: "webSearch", result: JSON.stringify({ query: "x", results: [{ content: [{ title: "Waze", url: "https://www.waze.com/a" }, { title: "FB", url: "https://facebook.com/b" }] }] }) }))
      .map((r) => `${r.title} ${r.host}`)).toEqual(["Waze waze.com", "FB facebook.com"]);
    expect(webResultsOf(tool({ name: "search_web", result: "Found 1 result(s)\n\n1. **Polpo docs**\n   https://polpo.sh/docs\n   Agents…" })))
      .toEqual([{ title: "Polpo docs", url: "https://polpo.sh/docs", host: "polpo.sh" }]);
  });
});

describe("per-tool cards", () => {
  test("browser: the page opened as a card with its title and host, a link to it", async () => {
    await render(<ToolInvocation tool={navigate} />);
    const card = q("[data-testid=tool-page-card]")!;
    expect(card.textContent).toBe("Jekyll Pub · Ristopub a Trapanijekyll.example.it");
    expect(card.getAttribute("href")).toBe("https://www.jekyll.example.it/menu");
    expect(card.getAttribute("rel")).toContain("noopener");
    expect(q("[data-testid=tool-kind-icon]")!.getAttribute("data-kind")).toBe("browser");
  });

  test("browser: a screenshot is a lazy thumbnail through the files API (thumb), no secret in the URL", async () => {
    await render(<ToolInvocation tool={screenshot} />);
    const img = q("[data-testid=tool-thumb] img") as HTMLImageElement;
    expect(img.getAttribute("loading")).toBe("lazy");
    const src = img.getAttribute("src")!;
    expect(src).toContain("/api/v1/files/read?path=.polpo%2Foutput%2Fabc%2Fhome-desktop.png");
    expect(src).toContain("&thumb=1");
    expect(src).not.toMatch(/token|apiKey|key=/i);
    // an image the server cannot give (a remote computer's path) leaves just its name
    await act(async () => { img.dispatchEvent(new Event("error")); });
    expect(q("[data-testid=tool-thumb]")).toBeNull();
    expect(q("[data-testid=tool-thumb-missing]")!.textContent).toBe("home-desktop.png");
  });

  test("browser: nothing extra while running, and a click is only its line", async () => {
    await render(<ToolInvocation tool={{ ...screenshot, state: "calling", result: undefined }} />);
    expect(q("[data-testid=tool-preview]")).toBeNull();
    await render(<ToolInvocation tool={tool({ name: "browser_click", arguments: { selector: ".x" }, result: "{}" })} />);
    expect(q("[data-testid=tool-preview]")).toBeNull();
  });

  test("image generation: the images as thumbnails with the prompt as caption", async () => {
    await render(<ToolInvocation tool={tool({
      name: "image_generate",
      arguments: { prompt: "Macro photo of navy car paint", path: "img/a.png" },
      result: "Image saved: img/a.png (1660.0 KB, 1024x1024)\nModel: gateway:openai/gpt-image-2 · cost $0.0063",
    })} />);
    const preview = q("[data-testid=tool-preview][data-kind=image]")!;
    expect(preview.querySelectorAll("[data-testid=tool-thumb]").length).toBe(1);
    expect(preview.querySelector("figcaption")!.textContent).toBe("Macro photo of navy car paint");
    expect(line()).toBe("Generated image · Macro photo of navy car paint");
  });

  test("image analysis: the image looked at and the start of the answer", async () => {
    await render(<ToolInvocation tool={tool({
      name: "image_analyze",
      arguments: { path: "img/a.png", prompt: "Describe" },
      result: "A close-up of a worker hammering a car panel.",
    })} />);
    const preview = q("[data-testid=tool-preview][data-kind=image]")!;
    expect(preview.querySelector("[data-testid=tool-thumb]")).not.toBeNull();
    expect(preview.textContent).toContain("A close-up of a worker");
    expect(line()).toBe("Looked at image · a.png");
  });

  test("shell: an exit-code badge, muted when 0 and destructive otherwise", async () => {
    await render(<ToolInvocation tool={tool({ name: "bash", arguments: { command: "npm test" }, result: "Exit code: 0\nok" })} />);
    expect(q("[data-testid=tool-exit-code]")!.textContent).toBe("exit 0");
    expect(q("[data-testid=tool-exit-code]")!.className).not.toContain("text-destructive");
    await render(<ToolInvocation tool={tool({ name: "bash", arguments: { command: "npm test" }, result: "Exit code: 1\nfail" })} />);
    expect(q("[data-testid=tool-exit-code]")!.textContent).toBe("exit 1");
    expect(q("[data-testid=tool-exit-code]")!.className).toContain("text-destructive");
    // the line itself stays the same sentence
    expect(line()).toBe("Ran bash · npm test");
  });

  test("files: lines changed on the line, the change as a diff in the details (not raw JSON)", async () => {
    await render(<ToolInvocation tool={tool({ name: "edit", arguments: { filePath: "src/content.ts", oldString: "a", newString: "b\nc" }, result: "Edit applied successfully." })} />);
    expect(q("[data-testid=tool-lines]")!.textContent).toBe("+2−1");
    await click(q("[data-testid=tool-call-line]"));
    const details = q("[data-testid=tool-file-details]")!;
    expect(details.textContent).toContain("content.ts");
    expect(q("[data-testid=tool-call-diff] .text-success")!.textContent).toBe("+b");
    expect(q("[data-testid=tool-call-diff] .text-destructive")!.textContent).toBe("-a");
    expect(q("[data-testid=tool-call-details]")!.textContent).not.toContain("\"oldString\"");
  });

  test("files: a write shows what it wrote and how many lines", async () => {
    await render(<ToolInvocation defaultOpen tool={tool({ name: "write", arguments: { path: "a.md", content: "# Hi\n\nThere" }, result: "Wrote file successfully." })} />);
    expect(q("[data-testid=tool-lines]")!.textContent).toBe("3 lines");
    expect(q("[data-testid=tool-file-details] pre")!.textContent).toBe("# Hi\n\nThere");
  });

  test("data: rows returned on the line", async () => {
    await render(<ToolInvocation tool={tool({ name: "data_sql", arguments: { sql: "SELECT * FROM t" }, result: JSON.stringify({ columns: [], rows: [{ a: 1 }, { a: 2 }] }) })} />);
    expect(q("[data-testid=tool-rows]")!.textContent).toBe("2 rows");
  });

  test("ask_agent: the other agent's avatar and answer, the question and answer as bubbles in the details", async () => {
    await render(<ToolInvocation tool={tool({
      name: "ask_agent",
      arguments: { agent: "foreman", question: "Can I build locally?" },
      result: "foreman answered:\nYes, go ahead with the local build.",
    })} />);
    const preview = q("[data-testid=tool-preview][data-kind=agent]")!;
    expect(preview.querySelector("[data-testid=jelly-avatar]")).toBeTruthy();
    expect(preview.textContent).toContain("Yes, go ahead with the local build.");
    expect(preview.textContent).not.toContain("answered:");
    await click(q("[data-testid=tool-call-line]"));
    const details = q("[data-testid=tool-agent-details]")!;
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(details.textContent).toContain("Can I build locally?");
    // open, the answer is in the details only (not twice)
    expect(q("[data-testid=tool-preview][data-kind=agent]")).toBeNull();
    // the answer is not repeated as a raw Output section
    expect(q("[data-testid=tool-call-details]")!.textContent).not.toContain("Output");
  });

  test("web search: the top results as links with their hosts", async () => {
    await render(<ToolInvocation tool={tool({
      name: "webSearch",
      arguments: { query: "autolavaggio trapani" },
      result: JSON.stringify({ results: [{ content: [{ title: "Waze", url: "https://www.waze.com/a" }, { title: "Rete imprese", url: "https://www.reteimprese.it/b" }] }] }),
    })} />);
    const links = qa("[data-testid=tool-preview][data-kind=search] a");
    expect(links.map((a) => a.textContent)).toEqual(["Wazewaze.com", "Rete impresereteimprese.it"]);
    expect(links[0].getAttribute("target")).toBe("_blank");
  });

  test("unknown tools keep the plain line and the raw input", async () => {
    await render(<ToolInvocation defaultOpen tool={tool({ name: "get_status", arguments: { id: "x" }, result: "fine" })} />);
    expect(line()).toBe("Get status · x");
    expect(q("[data-testid=tool-preview]")).toBeNull();
    expect(q("[data-testid=tool-kind-icon]")!.getAttribute("data-kind")).toBe("generic");
    // every argument, by name and value, not as JSON; the tool's own name in the footer
    const fields = q("[data-testid=tool-input-fields]")!;
    expect(fields.querySelector("dt")!.textContent).toBe("ID");
    expect(fields.querySelector("dd")!.textContent).toBe("x");
    expect(q("[data-testid=tool-call-details]")!.textContent).toContain("get_status");
  });

  test("a group shows the screenshots and images it made under its collapsed line", async () => {
    const image = tool({ id: "img", name: "image_generate", arguments: { prompt: "p", path: "b.png" }, result: "Image saved: b.png (1 KB)" });
    await render(<ToolCallGroup tools={[navigate, screenshot, image, tool({ id: "r", name: "read", arguments: { path: "a.ts" } })]} />);
    const strip = q("[data-testid=tool-thumb-strip]")!;
    expect(strip.querySelectorAll("[data-testid=tool-thumb]").length).toBe(2);
    expect(q("[data-testid=tool-call-group-line]")!.textContent).toBe("Used the browser, worked on an image, read a file");
    await click(q("[data-testid=tool-call-group-line]"));
    // open: each call shows its own card instead
    expect(q("[data-testid=tool-thumb-strip]")).toBeNull();
    expect(qa("[data-testid=tool-preview]").length).toBe(3);
  });

  test("browser context comes from the message: a click names the element from the last snapshot", async () => {
    const click1 = tool({ id: "c1", name: "browser_click", arguments: { selector: "@e12" }, result: "{}" });
    const ctx = browserContexts([snapshot, click1]);
    await render(<ToolBrowserContext.Provider value={ctx}><ToolInvocation tool={click1} /></ToolBrowserContext.Provider>);
    expect(line()).toBe("Clicked · «Accedi»");
  });
});

describe("thinking", () => {
  test("while the model thinks: a small closed row, never a big block", async () => {
    await render(
      <Reasoning isStreaming>
        <ReasoningTrigger />
        <ReasoningContent>Long thoughts…</ReasoningContent>
      </Reasoning>,
    );
    expect(q("button")!.textContent).toBe("Thinking…");
    expect(container.textContent).not.toContain("Long thoughts");
  });

  test("a message's thinking shows its seconds; tool calls in it get the browser context", async () => {
    const click1 = tool({ id: "c1", name: "browser_click", arguments: { selector: "@e12" }, result: "{}" });
    await render(
      <AssistantSegments
        isStreaming={false}
        segments={[
          { type: "thinking", content: "Checking the page", durationMs: 12_400 },
          { type: "tool", tool: snapshot },
          { type: "text", content: "Done." },
          { type: "tool", tool: click1 },
        ]}
      />,
    );
    expect(q("[data-testid=reasoning] button")!.textContent).toBe("12 s");
    expect(qa("[data-testid=tool-call-line]").map((l) => l.textContent)).toContain("Clicked · «Accedi»");
  });

  test("a task run's reasoning lasts from the previous step to when it was logged", () => {
    const [run] = buildTaskTranscript({
      prompt: "Do it",
      entries: [
        { _run: true, runId: "r1", startedAt: "2026-11-28T21:00:00.000Z" },
        { ts: "2026-11-28T21:00:02.000Z", type: "tool_result", toolId: "x", tool: "bash", content: "ok" },
        { ts: "2026-11-28T21:00:05.000Z", event: "activity" },
        { ts: "2026-11-28T21:00:09.500Z", type: "reasoning", text: "**Checking**" },
      ],
    });
    const thinking = run.messages.flatMap((m) => m.segments).find((s) => s.type === "thinking");
    expect(thinking).toMatchObject({ type: "thinking", durationMs: 7_500 });
  });
});

describe("images a connector tool returned in the chat", () => {
  const shot = tool({
    id: "cam", name: "mcp__printer__camera_snapshot", arguments: {},
    result: "[image 1 (image/jpeg): media img_abcdef123#0 — shown to the person in this chat; file .polpo/media/images/img_abcdef123/0.jpg]",
    images: [{ mediaId: "img_abcdef123", index: 0, url: "/api/v1/media/images/img_abcdef123/0", mimeType: "image/jpeg" }],
  });

  test("the call shows their previews, each opening its entry on the Media page", async () => {
    await render(<ToolInvocation tool={shot} />);
    const links = qa("[data-testid=tool-media-image]");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("/media?image=img_abcdef123");
    expect(links[0].querySelector("img")!.getAttribute("src")).toContain("/api/v1/media/images/img_abcdef123/0?thumb=1");
  });

  test("a collapsed group of calls shows them too; a call without images shows none", async () => {
    await render(<ToolCallGroup tools={[shot, tool({ id: "r", name: "read", arguments: { path: "a.txt" }, result: "x" })]} />);
    expect(qa("[data-testid=tool-media-image]")).toHaveLength(1);
    await render(<ToolInvocation tool={tool({ name: "read", result: "x" })} />);
    expect(q("[data-testid=tool-media-images]")).toBeNull();
  });
});
