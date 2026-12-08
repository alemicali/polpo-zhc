/**
 * The backup card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_backup_show — whether the backups are ready, the age of the newest ones, alerts and the
 * latest runs. Its UI calls the same tool to read it again.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { backupCardText, buildBackupCard, type BackupCard, type BackupCardInput } from "../mcp-backup-card.js";
import { BACKUP_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const BACKUP_CARD_URI = "ui://polpo/backup-card.html";
let seq = 0;

export async function loadBackupCard(deps: McpDeps): Promise<{ ok: true; card: BackupCard } | { ok: false; error: string }> {
  const r = unwrap(await deps.api("GET", "/api/v1/backup/status?archiver=0"));
  if (!r.ok) return { ok: false, error: r.error };
  const card = buildBackupCard({ ...(r.data as BackupCardInput), key: { createdAt: Date.now(), seq: ++seq }, link: dashboardLink(deps, "/config?section=backup") });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("backup").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  configured: z.boolean().optional().describe("whether settings.backup is set"),
  enabled: z.boolean().optional(),
  ages: z.array(looseObject).optional().describe("files / database: the newest successful backup and its age"),
  runs: z.array(looseObject).optional().describe("the latest runs"),
  link: z.string().optional().describe("the dashboard page"),
}).passthrough();

export function registerBackupCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("settings", READ, ["polpo_backup_show"]);

  registerAppResource(card, "Backup card", BACKUP_CARD_URI, {
    description: "The instance's backups: where they go, the newest files and database backups and their age, alerts and the latest runs.",
  }, async () => ({
    contents: [{
      uri: BACKUP_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: BACKUP_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_backup_show", {
    title: "Show the backups",
    description: "Show the instance's backups as a card: enabled or not, the bucket, the newest backup of the files and of the database and how old it is "
      + "(stale past the alert), missing tools or keys, alerts, the next runs and the latest runs. Use it when the person asks whether the backups are fine.",
    inputSchema: {},
    annotations: { title: "Show the backups", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: BACKUP_CARD_URI } },
  }, async () => {
    const r = await loadBackupCard(deps);
    return r.ok ? { content: [{ type: "text" as const, text: backupCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
