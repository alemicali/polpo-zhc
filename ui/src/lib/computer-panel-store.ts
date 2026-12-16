/**
 * The computer and browser side panel's state, per viewer:
 *
 * - open or closed per conversation / task run ("chat:<session>", "task:<id>"), kept in this
 *   browser (localStorage, best effort: a private window or blocked storage only forgets it);
 * - it opens by itself the first time a computer or browser tool starts there, unless the viewer
 *   closed it there (a closed scope stays closed until they open it again);
 * - its width (resizable on wide screens);
 * - what the chat's panel shows now (scope, activity, live), so the toggle in a header outside the
 *   chat column (page header, chat-first panel header) can draw its dot and open it.
 *
 * A new conversation (no session yet: "chat:new") is kept in memory only.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

const STORAGE_KEY = "polpo-computer-panel";
const MAX_SCOPES = 300;
export const PANEL_MIN_WIDTH = 320;
export const PANEL_MAX_WIDTH = 760;
export const PANEL_DEFAULT_WIDTH = 400;

type ScopeState = "open" | "closed";
interface Prefs { scopes: Record<string, ScopeState>; width?: number }

const ephemeral = (scope: string) => scope.endsWith(":new");

function readPrefs(): Prefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as Partial<Prefs> : {};
    const scopes = parsed.scopes && typeof parsed.scopes === "object" ? parsed.scopes : {};
    return { scopes: { ...scopes }, ...(typeof parsed.width === "number" ? { width: parsed.width } : {}) };
  } catch {
    return { scopes: {} };
  }
}

let prefs: Prefs | null = null;
const memory: Record<string, ScopeState> = {};
const listeners = new Set<() => void>();
let version = 0;

function current(): Prefs {
  prefs ??= readPrefs();
  return prefs;
}

function emit() {
  version += 1;
  listeners.forEach((l) => l());
}

function persist() {
  const p = current();
  const keys = Object.keys(p.scopes);
  if (keys.length > MAX_SCOPES) for (const k of keys.slice(0, keys.length - MAX_SCOPES)) delete p.scopes[k];
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(p)); } catch { /* storage blocked: kept in memory */ }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function panelScopeState(scope: string): ScopeState | undefined {
  return ephemeral(scope) ? memory[scope] : current().scopes[scope];
}

export function setPanelOpen(scope: string, open: boolean) {
  const value: ScopeState = open ? "open" : "closed";
  if (ephemeral(scope)) memory[scope] = value;
  else {
    const p = current();
    // re-insert: the most recent scopes are the ones kept
    delete p.scopes[scope];
    p.scopes[scope] = value;
    persist();
  }
  emit();
}

/** A new conversation got its session: start the next new one afresh. */
export function forgetEphemeralScopes() {
  let changed = false;
  for (const k of Object.keys(memory)) { delete memory[k]; changed = true; }
  if (changed) emit();
}

export function panelWidth(): number {
  const w = current().width ?? PANEL_DEFAULT_WIDTH;
  return Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, w));
}

export function setPanelWidth(width: number) {
  current().width = Math.round(Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, width)));
  persist();
  emit();
}

/** Forget everything (tests). */
export function resetComputerPanelStore() {
  prefs = null;
  for (const k of Object.keys(memory)) delete memory[k];
  chatStatus = EMPTY_CHAT_STATUS;
  emit();
}

/** Re-render on any change of the panel's state. */
function useVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

export interface PanelActivitySignal {
  /** Computer or browser calls in this conversation / run. */
  count: number;
  /** One of them is running now. */
  live: boolean;
}

/**
 * Open or closed in `scope`, and the auto-open: the first time a computer or browser tool starts
 * there (one is running, or a new one shows up while the page is open) it opens, unless the
 * viewer closed it there.
 */
export function useComputerPanel(scope: string | null, signal: PanelActivitySignal, ready = true) {
  useVersion();
  const open = scope ? panelScopeState(scope) === "open" : false;
  const seen = useRef<{ scope: string | null; count: number } | null>(null);
  useEffect(() => {
    if (!scope || !ready) return;
    const before = seen.current?.scope === scope ? seen.current.count : undefined;
    seen.current = { scope, count: signal.count };
    if (panelScopeState(scope) !== undefined) return;
    const started = signal.live || (before !== undefined && signal.count > before);
    if (started) setPanelOpen(scope, true);
  }, [scope, ready, signal.count, signal.live]);
  const setOpen = useCallback((next: boolean) => { if (scope) setPanelOpen(scope, next); }, [scope]);
  return { open, setOpen, toggle: () => setOpen(!open) };
}

export function usePanelWidth(): number {
  useVersion();
  return panelWidth();
}

// ── The chat's panel, for toggles outside the chat column ──

export interface ChatPanelStatus extends PanelActivitySignal { scope: string | null; open: boolean }
const EMPTY_CHAT_STATUS: ChatPanelStatus = { scope: null, open: false, count: 0, live: false };
let chatStatus: ChatPanelStatus = EMPTY_CHAT_STATUS;

export function publishChatPanelStatus(next: ChatPanelStatus | null) {
  const value = next ?? EMPTY_CHAT_STATUS;
  if (value.scope === chatStatus.scope && value.open === chatStatus.open && value.count === chatStatus.count && value.live === chatStatus.live) return;
  chatStatus = value;
  emit();
}

export function useChatPanelStatus(): ChatPanelStatus {
  useVersion();
  return chatStatus;
}
