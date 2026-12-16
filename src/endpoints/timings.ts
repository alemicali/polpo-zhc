/** Endpoint run timings in words (logs, MCP). */
import type { EndpointRunTimings } from "./types.js";

/** A run's timings in one line ("interrupt 12 ms (1) · prepare 30 ms · …"). */
export function timingsText(t: EndpointRunTimings | undefined): string {
  if (!t) return "";
  const ms = (v?: number) => (v === undefined ? undefined : `${v} ms`);
  return [
    t.cancelled ? `interrupt ${ms(t.interruptMs)} (${t.cancelled})` : undefined,
    t.prepareMs !== undefined ? `prepare ${ms(t.prepareMs)}` : undefined,
    t.setupMs !== undefined ? `setup ${ms(t.setupMs)}` : undefined,
    t.modelMs !== undefined ? `model ${ms(t.modelMs)}` : undefined,
    t.firstTextMs !== undefined ? `first text ${ms(t.firstTextMs)}` : undefined,
    t.totalMs !== undefined ? `total ${ms(t.totalMs)}` : undefined,
  ].filter(Boolean).join(" · ");
}
