/**
 * Access keys of a hosted server's public URL: one key per client (Claude Desktop, ChatGPT…), shown
 * once when created, revocable one by one. With keys, "public writes with approval" lets keyed
 * clients call the write tools, each call waiting for a person in Approvals.
 */
import { useState } from "react";
import { toast } from "sonner";
import { Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import type { McpHostedServer, McpServerAccessKey } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Switch } from "./connector-bits";

type Created = { key: string; accessKey: McpServerAccessKey };

export function HostedAccessKeys({
  server, busy, act, createKey, revokeKey, updateSettings,
}: {
  server: McpHostedServer;
  busy: boolean;
  act: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  createKey: (name: string) => Promise<Created & { requireKey: boolean }>;
  revokeKey: (keyId: string) => Promise<void>;
  updateSettings: (req: { requireKey?: boolean; publicWrites?: "approval" | "off" }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [created, setCreated] = useState<Created | null>(null);
  const [revoke, setRevoke] = useState<McpServerAccessKey | null>(null);
  const [writesConfirm, setWritesConfirm] = useState(false);
  const keys = server.accessKeys ?? [];
  const requireKey = !!server.requireKey;
  const writes = server.publicWrites === "approval";
  const url = server.publicUrl ?? "";

  const create = async () => {
    const n = name.trim();
    if (!n) return;
    try {
      const r = await createKey(n);
      setCreated({ key: r.key, accessKey: r.accessKey });
      setName("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  const copy = (text: string, what: string) => void navigator.clipboard?.writeText(text).then(() => toast.success(`${what} copied`));

  return (
    <div className="space-y-3 border-t pt-4" data-testid="hosted-access-keys">
      <p className="flex items-center gap-2 text-sm font-medium"><KeyRound className="h-4 w-4" /> Access keys</p>
      <p className="text-xs text-muted-foreground">
        One key per client that connects to the public URL. A key is shown only once, when you create it; revoking it stops that client at once.
      </p>

      <div className="flex items-center justify-between gap-3 text-sm">
        <span>Require a key on the public URL</span>
        <Switch checked={requireKey} label="Require a key on the public URL" disabled={busy}
          onChange={(v) => void act(v ? "Key required" : "No key required", () => updateSettings({ requireKey: v }))} />
      </div>
      {requireKey && !keys.length && (
        <p className="text-xs text-warning" role="note">No keys yet: the public URL refuses every call until you create one.</p>
      )}
      {!requireKey && (
        <p className="text-xs text-muted-foreground" role="note">Anyone with the URL can call the read tools. Creating the first key turns this on.</p>
      )}

      <div className="flex items-center justify-between gap-3 text-sm">
        <span>Public writes, each call approved by a person</span>
        <Switch checked={writes} label="Public writes with approval" disabled={busy || !requireKey}
          onChange={(v) => { if (v) setWritesConfirm(true); else void act("Public writes off", () => updateSettings({ publicWrites: "off" })); }} />
      </div>
      {writes && (
        <p className="text-xs text-muted-foreground" role="note">
          Clients with a key also see the write tools. Each write waits in Approvals and runs only after a yes; the client is told it is pending.
        </p>
      )}

      {keys.length > 0 && (
        <ul className="divide-y rounded-md border text-sm">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate font-medium">{k.name}</p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{k.prefix}…</span> · created {new Date(k.createdAt).toLocaleDateString()}
                  {" · "}{k.lastUsedAt ? `last used ${new Date(k.lastUsedAt).toLocaleString()}` : "never used"}
                </p>
              </div>
              <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => setRevoke(k)}>
                <Trash2 className="h-3.5 w-3.5" /> Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex gap-2">
        <Input value={name} placeholder="Client name, e.g. Claude Desktop" disabled={busy} maxLength={60}
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
        <Button size="sm" disabled={busy || !name.trim()} onClick={() => void create()}><Plus className="h-3.5 w-3.5" /> New key</Button>
      </div>

      {created && (
        <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs" role="status" data-testid="hosted-new-key">
          <p className="font-medium">Key for {created.accessKey.name}: copy it now, it will not be shown again.</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded-sm bg-background px-2 py-1 font-mono">{created.key}</code>
            <Button size="sm" variant="outline" onClick={() => copy(created.key, "Key")}><Copy className="h-3.5 w-3.5" /> Copy</Button>
          </div>
          {url && (
            <>
              <p className="text-muted-foreground">Clients send it as <span className="font-mono">Authorization: Bearer &lt;key&gt;</span>. A client that takes only a URL can use:</p>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded-sm bg-background px-2 py-1 font-mono">{`${url}?key=${created.key}`}</code>
                <Button size="sm" variant="outline" onClick={() => copy(`${url}?key=${created.key}`, "URL")}><Copy className="h-3.5 w-3.5" /> Copy</Button>
              </div>
            </>
          )}
          <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>Done</Button>
        </div>
      )}

      <ConfirmDialog
        open={!!revoke}
        onOpenChange={(o) => { if (!o) setRevoke(null); }}
        title={`Revoke the key for ${revoke?.name ?? ""}?`}
        description="That client is refused from now on. The other keys keep working."
        destructive
        confirmLabel="Revoke"
        onConfirm={() => {
          const k = revoke;
          setRevoke(null);
          if (k) void act("Key revoked", () => revokeKey(k.id));
        }}
      />
      <ConfirmDialog
        open={writesConfirm}
        onOpenChange={setWritesConfirm}
        title="Allow writes from keyed clients?"
        description="Clients with a key will also see the write tools (e.g. creating or changing listings). Every write waits for a person's approval in Approvals before it runs."
        confirmLabel="Allow with approval"
        onConfirm={() => {
          setWritesConfirm(false);
          void act("Public writes with approval", () => updateSettings({ publicWrites: "approval" }));
        }}
      />
    </div>
  );
}
