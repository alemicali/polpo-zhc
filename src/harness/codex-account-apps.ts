/**
 * A ChatGPT sign-in brings the account's own apps and plugins into Codex (MCP server "codex_apps":
 * the person's Gmail, Drive, contacts and whatever else they connected on chatgpt.com). An agent
 * works with the tools Polpo gives it, under its permissions and approvals, so every Codex Polpo
 * starts has them off (Claude Code has --strict-mcp-config / strictMcpConfig for the same reason).
 */
export const CODEX_ACCOUNT_APPS_OFF = { apps: false, plugins: false } as const;

/** The same as root overrides of the codex command line. */
export function codexAccountAppsOffArgs(): string[] {
  return Object.entries(CODEX_ACCOUNT_APPS_OFF).flatMap(([k, v]) => ["-c", `features.${k}=${v}`]);
}
