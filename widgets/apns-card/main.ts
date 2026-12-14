/**
 * Polpo native iOS push card: an MCP App (https://modelcontextprotocol.io/extensions/apps/overview)
 * shown by `polpo_apns_show` (and by `polpo_apns_test`, with its result) in Claude, ChatGPT and other
 * hosts — APNs configured or what is missing, the devices by environment, Live Activities, the Expo
 * app's devices, and a test push's answer from Apple per device. Open (full screen), Send a test
 * push, Ask, Read again. Several cards: the newest stays live.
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
import { apnsTestFromOutput, type ApnsCard } from "../../src/server/mcp-apns-card.js";
import { renderView, stringsFor, type ViewEnv } from "./view.js";
import { applyInstanceAppearance } from "../shared/theme.js";

const app = new App({ name: "polpo-apns-card", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const root = document.getElementById("root")!;

let ctx: McpUiHostContext = {};
let card: ApnsCard | undefined;
let test: ViewEnv["test"];
let testError: string | undefined;
let error: string | undefined;
let busy = false;
let superseded = false;

const fullscreen = () => ctx.displayMode === "fullscreen";
const canFullscreen = () => (ctx.availableDisplayModes ?? []).includes("fullscreen");

function render(): void {
  renderView(root, {
    card, test, testError, error, locale: ctx.locale ?? navigator.language,
    full: fullscreen(), canFullscreen: canFullscreen(), busy, superseded,
    onOpen: () => { if (!superseded) void app.requestDisplayMode({ mode: "fullscreen" }).catch(() => {}); },
    onAsk: () => void ask(),
    onRefresh: () => void load(),
    onTest: () => void sendTest(),
    onLink: (url) => void app.openLink({ url }).catch(() => {}),
  });
}

async function ask(): Promise<void> {
  if (superseded) return;
  const t = stringsFor(ctx.locale ?? navigator.language);
  await app.sendMessage({ role: "user", content: [{ type: "text", text: test && test.failed > 0 ? t.askFailedText : t.askText }] }).catch(() => {});
}

function adopt(next: unknown): boolean {
  const c = next as ApnsCard | undefined;
  if (!c || typeof c !== "object" || (c as { kind?: string }).kind !== "apns") return false;
  card = c;
  applyInstanceAppearance(c.appearance);
  error = undefined;
  return true;
}

const text = (res: { content?: Array<{ type: string; text?: string }> }) => res.content?.map((x) => x.text ?? "").join(" ") || "error";

async function load(): Promise<void> {
  if (busy) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({ name: "polpo_apns_show", arguments: {} });
    if (res.isError) throw new Error(text(res as never));
    adopt(res.structuredContent);
    joinElection();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    busy = false;
    render();
  }
}

/** A test push to every active device (the person clicked), then the status again: dead tokens are gone. */
async function sendTest(): Promise<void> {
  if (busy || superseded) return;
  busy = true;
  testError = undefined;
  render();
  try {
    const res = await app.callServerTool({ name: "polpo_apns_test", arguments: {} });
    if (res.isError) throw new Error(text(res as never));
    const t = apnsTestFromOutput(res.structuredContent);
    if (t) test = { ...t, at: new Date().toISOString() };
  } catch (err) {
    testError = err instanceof Error ? err.message : String(err);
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
  channel = new BroadcastChannel("polpo-apns-card");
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
app.addEventListener("toolresult", (result) => {
  if (result.isError) {
    error = result.content?.map((x) => ("text" in x ? x.text : "")).join(" ") || "error";
  } else if (adopt(result.structuredContent)) {
    joinElection();
  } else {
    // polpo_apns_test's result: Apple's answer per device, then the status around it
    const t = apnsTestFromOutput(result.structuredContent);
    if (t) { test = { ...t, at: new Date().toISOString() }; void load(); }
  }
  render();
});

render();
await app.connect();
applyContext(app.getHostContext() ?? {});
render();
