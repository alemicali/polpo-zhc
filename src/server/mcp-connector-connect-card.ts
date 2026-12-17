/**
 * The connector-connect card (MCP App, widgets/connector-connect-card): one connector and how to
 * connect it — already working, a sign-in link to open (OAuth), or the dashboard page where its
 * token or app is set up (docs/autonomy.md §9). The text form is what hosts without apps read.
 */
import type { CardAppearance } from "./mcp-server/card-appearance.js";

export type ConnectorConnectState = "connected" | "sign_in" | "setup" | "per_identity" | "error";

export interface ConnectorConnectCard {
  kind: "connector-connect";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  id: string;
  name: string;
  state: ConnectorConnectState;
  /** The sign-in link (state sign_in), valid about 10 minutes. */
  authorizationUrl?: string;
  /** Where the person finishes the setup in the dashboard. */
  setupUrl?: string;
  error?: string;
  toolCount?: number;
  appearance?: CardAppearance;
}

export function connectorConnectCardText(c: ConnectorConnectCard): string {
  switch (c.state) {
    case "connected": return `${c.name} (${c.id}) is connected${c.toolCount !== undefined ? `: ${c.toolCount} tools` : ""}.`;
    case "sign_in": return `The person opens this link to sign in and allow ${c.name} (valid about 10 minutes):\n${c.authorizationUrl}`;
    case "per_identity": return `${c.name} (${c.id}) is per identity: each account signs in on its own (polpo_connector_account_connect).${c.setupUrl ? ` ${c.setupUrl}` : ""}`;
    case "setup": return `${c.name} (${c.id}) is set up in the dashboard${c.error ? ` (${c.error})` : ""}: ${c.setupUrl ?? ""}`.trim();
    default: return `${c.name} (${c.id}) could not be connected: ${c.error ?? "unknown error"}.${c.setupUrl ? ` ${c.setupUrl}` : ""}`;
  }
}
