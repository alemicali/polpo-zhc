/**
 * Polpo approval card: an MCP App (https://modelcontextprotocol.io/extensions/apps/overview) shown by
 * `polpo_approval_show` in Claude, ChatGPT and other hosts — what waits for a person (an agent's
 * actions, approval gates) with the answers once / always / edit / ask for changes / no, given through
 * `polpo_approval_resolve`. Several cards: the newest stays live.
 *
 * Built by widgets/build.mjs into one HTML file (src/server/mcp-widgets.generated.ts).
 */
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { ApprovalCard } from "../../src/server/mcp-approval-card.js";
import { renderView, type Answer, type ViewEnv } from "./view.js";
import { applyInstanceAppearance } from "../shared/theme.js";

const app = new App({ name: "polpo-approval-card", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const root = document.getElementById("root")!;

let ctx: McpUiHostContext = {};
let card: ApprovalCard | undefined;
let error: string | undefined;
let busy = false;
let superseded = false;
let editing: ViewEnv["editing"];
/** The arguments the card was shown with (a refresh keeps the same view). */
let shownWith: Record<string, unknown> = {};

function render(): void {
  renderView(root, {
    card, error, locale: ctx.locale ?? navigator.language, busy, superseded, editing,
    onAnswer: (a) => void answer(a),
    onMode: (next) => { editing = next; render(); },
    onType: (text) => { if (editing) editing = { ...editing, text }; },
    onRefresh: () => void load(),
    onLink: (url) => void app.openLink({ url }).catch(() => {}),
  });
}

function adopt(next: unknown): void {
  const c = next as ApprovalCard | undefined;
  if (!c || typeof c !== "object" || (c as { kind?: string }).kind !== "approvals") return;
  card = c;
  applyInstanceAppearance(c.appearance);
  error = undefined;
}

const text = (res: { content?: Array<{ type: string; text?: string }> }) => res.content?.map((x) => x.text ?? "").join(" ") || "error";

async function load(): Promise<void> {
  if (busy) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({ name: "polpo_approval_show", arguments: shownWith });
    if (res.isError) throw new Error(text(res as never));
    adopt(res.structuredContent);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    busy = false;
    render();
  }
}

async function answer(a: Answer): Promise<void> {
  if (busy || superseded) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "polpo_approval_resolve",
      arguments: { id: a.id, decision: a.answer === "revise" ? "request_changes" : a.decision, ...(a.answer && a.answer !== "revise" ? { answer: a.answer } : {}), ...(a.editedArgs ? { edited_args: a.editedArgs } : {}), ...(a.note ? { note: a.note } : {}) },
    });
    if (res.isError) throw new Error(text(res as never));
    editing = undefined;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    busy = false;
  }
  await load();
}

// ── Newest card wins (within the conversation) ──

let channel: BroadcastChannel | undefined;
const instanceId = Math.random().toString(36).slice(2);
const peers = new Map<string, { createdAt: number; seq: number; instanceId: string }>();

function isNewer(other: { createdAt: number; seq: number; instanceId: string }): boolean {
  const mine = card!.key;
  if (other.createdAt !== mine.createdAt) return other.createdAt > mine.createdAt;
  if (other.seq !== mine.seq) return other.seq > mine.seq;
  return other.instanceId > instanceId;
}

function joinElection(): void {
  if (channel || !card || typeof BroadcastChannel === "undefined") return;
  channel = new BroadcastChannel("polpo-approval-card");
  const me = () => ({ ...card!.key, instanceId });
  channel.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as { type?: string; createdAt?: number; seq?: number; instanceId?: string } | null;
    if (!msg || msg.instanceId === instanceId || typeof msg.createdAt !== "number" || typeof msg.seq !== "number" || !card) return;
    if (msg.type === "hello") channel!.postMessage({ type: "here", ...me() });
    peers.set(msg.instanceId!, { createdAt: msg.createdAt, seq: msg.seq, instanceId: msg.instanceId! });
    const was = superseded;
    superseded = [...peers.values()].some(isNewer);
    if (was !== superseded) render();
  };
  channel.postMessage({ type: "hello", ...me() });
}

// ── Host ──

function applyContext(next: Partial<McpUiHostContext>): void {
  ctx = { ...ctx, ...next };
  if (next.theme) applyDocumentTheme(next.theme);
  if (next.styles?.variables) applyHostStyleVariables(next.styles.variables);
  if (next.styles?.css?.fonts) applyHostFonts(next.styles.css.fonts);
  const inset = ctx.safeAreaInsets;
  if (inset) root.style.padding = `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px`;
}

app.addEventListener("hostcontextchanged", (changed) => { applyContext(changed); render(); });
app.addEventListener("toolinput", (p) => {
  if (p.arguments && typeof p.arguments === "object") shownWith = p.arguments as Record<string, unknown>;
});
app.addEventListener("toolresult", (result) => {
  if (result.isError) {
    error = result.content?.map((x) => ("text" in x ? x.text : "")).join(" ") || "error";
  } else {
    card = undefined;
    adopt(result.structuredContent);
    joinElection();
  }
  render();
});

render();
await app.connect();
applyContext(app.getHostContext() ?? {});
render();
