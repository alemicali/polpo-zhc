/**
 * The browser's irreversible-click net and pre-submit check (docs/autonomy.md §6.4), shared by the
 * run gate (gate.ts) and the chat gate (chat-gate.ts). A browser tool carries a classifier
 * (`autonomyClassify`): for a click it reads the element's label and the page, and a click that
 * reads like buy, pay, publish, send, offer or delete is decided with that effect — so it asks
 * unless an active intent covers it. When the intent has preview values, the page is checked
 * against them before the click: a mismatch blocks it and says what differs.
 */
import { comparePreview } from "@polpo-ai/core/intents";
import type { ToolEffect } from "@polpo-ai/core/autonomy";
import type { DecideResult } from "./service.js";

export interface ClassifiedTarget {
  effect: ToolEffect;
  label?: string;
  url?: string;
  domain?: string;
  /** A message's chat, by name (chat-target.ts). */
  chat?: string;
  /** The page's text and field values, for the pre-submit check. */
  snapshot?: () => Promise<string>;
}
export type ToolClassifier = (args: Record<string, unknown>) => Promise<ClassifiedTarget | undefined>;

export const classifierOf = (tool: unknown): ToolClassifier | undefined =>
  (tool as { autonomyClassify?: ToolClassifier } | undefined)?.autonomyClassify;

export async function classify(c: ToolClassifier | undefined, args: Record<string, unknown>): Promise<ClassifiedTarget | undefined> {
  if (!c) return undefined;
  try { return await c(args); } catch { return undefined; }
}

/** The arguments the person sees (and that identify the request): the element and the page added. */
export function withTarget(args: Record<string, unknown>, t: ClassifiedTarget | undefined): Record<string, unknown> {
  if (!t) return args;
  return { ...args, ...(t.label ? { __element: t.label } : {}), ...(t.url ? { __page: t.url } : {}), ...(t.chat ? { __chat: t.chat } : {}) };
}

/** The person's edited arguments, without what withTarget added. */
export function withoutTarget(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([k]) => !k.startsWith("__")));
}

/** Refusal text when the page does not show the intent's preview values; undefined when it does. */
export async function preSubmitCheck(result: DecideResult, t: ClassifiedTarget | undefined): Promise<string | undefined> {
  const preview = result.intent?.preview;
  if (!preview || !t?.snapshot) return undefined;
  let page: string;
  try { page = await t.snapshot(); } catch { return undefined; }
  if (!page) return undefined;
  const missing = comparePreview(preview, page);
  if (!missing.length) return undefined;
  return `Not clicked: the page does not show what the intent "${result.intent!.goal}" says (${missing.map((m) => `${m.field}: "${m.expected}"`).join(", ")}). `
    + "Fix the form so it matches, check it with browser_snapshot, then click again. If the values must change, tell the person.";
}
