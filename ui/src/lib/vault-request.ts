/**
 * The secure credential form an agent asks for in a chat (tool request_vault_entry).
 *
 * The form saves the values itself (POST /vault/entries, encrypted at rest); the agent is told
 * only the entry's name, type and a masked summary. Nothing typed in the form reaches the model
 * or the chat history.
 */
import type { VaultRequestData, VaultRequestOutcome } from "@/hooks/use-polpo";

const TYPES = new Set(["smtp", "imap", "oauth", "api_key", "login", "custom", "address", "card"]);

/** The form's request from the tool call's arguments (or the server's vault_request chunk). */
export function vaultRequestFromArgs(args: Record<string, unknown>, agent: string): VaultRequestData {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const type = str(args.type);
  const fields = Array.isArray(args.fields)
    ? args.fields.filter((f): f is string => typeof f === "string" && !!f.trim()).map((f) => f.trim()).slice(0, 12)
    : [];
  const label = str(args.label);
  const reason = str(args.reason);
  return {
    agent: str(args.agent) ?? agent,
    service: str(args.service) ?? "",
    type: (type && TYPES.has(type) ? type : "custom") as VaultRequestData["type"],
    ...(label ? { label } : {}),
    ...(reason ? { reason } : {}),
    ...(fields.length ? { fields } : {}),
  };
}

/** What the agent reads after the form: never a value. */
export function vaultRequestReply(request: VaultRequestData, outcome: VaultRequestOutcome): string {
  if (outcome.action === "cancel") {
    return `[vault form] I did not add "${request.label ?? request.service}" to the vault (form closed).`;
  }
  const name = outcome.label ? `"${outcome.service}" (${outcome.label})` : `"${outcome.service}"`;
  return `[vault form] Saved in ${request.agent}'s vault: ${name}, type ${outcome.type}${outcome.summary ? `, ${outcome.summary}` : ""}. `
    + "The values were typed in the secure form and are not in this conversation: use the entry by its service name.";
}
