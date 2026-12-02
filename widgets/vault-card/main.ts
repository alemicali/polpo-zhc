/**
 * Polpo vault card: an MCP App (https://modelcontextprotocol.io/extensions/apps/overview) shown by
 * `polpo_vault_show` in Claude, ChatGPT and other hosts — an agent's addresses, payment cards
 * (masked), other credentials (field names only) and the latest card payments; or one entry.
 * Open in the dashboard, Open (full screen), Ask, Refresh. Several cards of the same view: the
 * newest stays live.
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
import type { VaultCard } from "../../src/server/mcp-vault-card.js";
import { renderView, stringsFor } from "./view.js";
import { applyInstanceAppearance } from "../shared/theme.js";

type Args = { agent?: string; service?: string };

const app = new App({ name: "polpo-vault-card", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const root = document.getElementById("root")!;

let ctx: McpUiHostContext = {};
let card: VaultCard | undefined;
let args: Args = {};
let error: string | undefined;
let busy = false;
let superseded = false;

const fullscreen = () => ctx.displayMode === "fullscreen";
const canFullscreen = () => (ctx.availableDisplayModes ?? []).includes("fullscreen");

function render(): void {
  renderView(root, {
    card, error, locale: ctx.locale ?? navigator.language,
    full: fullscreen(), canFullscreen: canFullscreen(), busy, superseded,
    onOpen: () => { if (!superseded) void app.requestDisplayMode({ mode: "fullscreen" }).catch(() => {}); },
    onAsk: () => void ask(),
    onRefresh: () => void load(args),
    onLink: (url) => void app.openLink({ url }).catch(() => {}),
    onShow: (service) => void load({ agent: card?.agent ?? args.agent, ...(service ? { service } : {}) }),
  });
}

async function ask(): Promise<void> {
  if (superseded || !card) return;
  const t = stringsFor(ctx.locale ?? navigator.language);
  await app.sendMessage({ role: "user", content: [{ type: "text", text: t.askText(card.agent, card.service) }] }).catch(() => {});
}

function adopt(next: unknown): void {
  const c = next as VaultCard | undefined;
  if (!c || typeof c !== "object" || (c as { kind?: string }).kind !== "vault") return;
  card = c;
  args = { agent: c.agent, ...(c.service ? { service: c.service } : {}) };
  applyInstanceAppearance(c.appearance);
  error = undefined;
}

const text = (res: { content?: Array<{ type: string; text?: string }> }) => res.content?.map((x) => x.text ?? "").join(" ") || "error";

/** Load (or refresh) the card for these arguments through the same tool. */
async function load(next: Args): Promise<void> {
  if (busy || !next.agent) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({ name: "polpo_vault_show", arguments: next as Record<string, unknown> });
    if (res.isError) throw new Error(text(res as never));
    adopt(res.structuredContent);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    busy = false;
    render();
  }
}

// ── Newest card wins (per view, within the conversation) ──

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
  channel = new BroadcastChannel(`polpo-vault-card:${card.agent}:${card.service ?? ""}`);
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

const fromInput = (a: Record<string, unknown> | undefined) => {
  if (!a) return;
  args = { ...(typeof a.agent === "string" ? { agent: a.agent } : {}), ...(typeof a.service === "string" ? { service: a.service } : {}) };
};
app.addEventListener("hostcontextchanged", (changed) => { applyContext(changed); render(); });
app.addEventListener("toolinputpartial", (p) => fromInput(p.arguments));
app.addEventListener("toolinput", (p) => fromInput(p.arguments));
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
