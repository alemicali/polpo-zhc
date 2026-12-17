/**
 * The connector sign-in a chat tool call asked for (connector_connect, connector_account_connect,
 * their MCP twins): the connector and the link the person opens. The chat shows it as a card
 * instead of a raw link (docs/autonomy.md §9).
 */
const CONNECT_TOOL = /^(?:polpo_)?connector(?:_account)?_connect(?:_show)?$/;

export interface ConnectorSignIn {
  id?: string;
  account?: string;
  url: string;
}

export function connectorSignIn(tc: { name: string; arguments?: Record<string, unknown>; result?: string; state?: string }): ConnectorSignIn | undefined {
  const name = tc.name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "");
  if (!CONNECT_TOOL.test(name) || !tc.result || tc.state === "error") return undefined;
  const url = /https:\/\/[^\s)"'<>]+/.exec(tc.result)?.[0];
  if (!url || !/authori[sz]|sign in|accedi/i.test(tc.result)) return undefined;
  const id = typeof tc.arguments?.id === "string" ? tc.arguments.id : undefined;
  const account = typeof tc.arguments?.account === "string" ? tc.arguments.account : undefined;
  return { url, ...(id ? { id } : {}), ...(account ? { account } : {}) };
}
