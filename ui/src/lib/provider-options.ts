/**
 * OpenCode's providerOptions as JSON text (settings.harnesses.opencode.providerOptions and an
 * agent's engine.openCode.providerOptions): parsing and checks, as the server does them.
 */
export const PROVIDER_OPTIONS_EXAMPLE = '{ "gateway": { "only": ["moonshotai"] } }';
/** As the server: at most 4 KB of JSON. */
const MAX_BYTES = 4096;

/** The text as providerOptions: undefined when empty, else an object or the reason it is not one. */
export function parseProviderOptionsText(text: string): { value?: Record<string, unknown>; error?: string } {
  if (!text.trim()) return {};
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { error: "Not valid JSON" }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: `A JSON object, e.g. ${PROVIDER_OPTIONS_EXAMPLE}` };
  if (new TextEncoder().encode(JSON.stringify(v)).length > MAX_BYTES) return { error: "At most 4 KB" };
  return Object.keys(v).length ? { value: v as Record<string, unknown> } : {};
}
