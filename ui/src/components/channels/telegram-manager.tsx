/**
 * Manage a Telegram chat from the dashboard, as Polpo or an agent's bot: edit or delete a message
 * the bot sent, pin or unpin, create, rename, close, reopen or delete a forum topic.
 * POST /telegram/manage (useTelegram().manage).
 */
import { useState } from "react";
import { Loader2, Wrench } from "lucide-react";
import { toast } from "sonner";
import { useTelegram } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MANAGE_KINDS, composeManage, manageFields, manageIsDestructive, type ManageKind } from "@/lib/telegram-manage";

const selectClass = "h-8 rounded-md border border-input bg-background px-2 text-xs";

export function TelegramManager() {
  const { chats, manage } = useTelegram();
  const [to, setTo] = useState("");
  const [agent, setAgent] = useState("");
  const [kind, setKind] = useState<ManageKind>("edit");
  const [f, setF] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => { setArmed(false); setF((x) => ({ ...x, [k]: e.target.value })); };
  if (!chats?.bots.length) return null;
  const fields = manageFields(kind);

  const submit = async () => {
    try {
      if (!to) throw new Error("Pick the chat");
      const action = composeManage(kind, f);
      if (manageIsDestructive(kind) && !armed) {
        setArmed(true);
        return;
      }
      setBusy(true);
      const r = await manage({ to, ...(agent ? { agent } : {}), action });
      toast.success(r.topic !== undefined ? `Topic created (number ${r.topic})` : "Done");
      setF({});
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
      setArmed(false);
    }
  };

  return (
    <div className="space-y-2 text-xs" data-testid="telegram-manager">
      <div className="flex flex-wrap gap-1.5">
        <select aria-label="Chat" className={`${selectClass} min-w-40 flex-1`} value={to} onChange={(e) => { setArmed(false); setTo(e.target.value); }}>
          <option value="">Chat…</option>
          {chats.chats.filter((c) => !c.id.includes(":topic:")).map((c) => <option key={c.id} value={c.id}>{c.name} · {c.kind}</option>)}
        </select>
        <select aria-label="As" className={selectClass} value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">As the sender's bot</option>
          {chats.bots.filter((b) => b.agent).map((b) => <option key={b.key} value={b.agent}>As {b.agent}</option>)}
        </select>
        <select aria-label="Action" className={selectClass} value={kind} onChange={(e) => { setArmed(false); setKind(e.target.value as ManageKind); }} data-testid="telegram-manage-kind">
          {MANAGE_KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {fields.message && <Input className="h-8 w-36 text-xs" inputMode="numeric" placeholder={fields.message === "optional" ? "Message id (optional)" : "Message id"} value={f.messageId ?? ""} onChange={set("messageId")} />}
        {fields.topic && <Input className="h-8 w-28 text-xs" inputMode="numeric" placeholder="Topic number" value={f.topic ?? ""} onChange={set("topic")} />}
        {fields.name && <Input className="h-8 flex-1 text-xs" placeholder="Topic name" value={f.name ?? ""} onChange={set("name")} />}
        {fields.icon && <Input className="h-8 w-40 text-xs" placeholder={kind === "topic_icon" ? "Icon: 🔧 💡 ⚙️ …" : "Icon (optional): 🔧 💡 ⚙️ …"} value={f.icon ?? ""} onChange={set("icon")} />}
        {fields.silent && (
          <label className="flex items-center gap-1 text-muted-foreground">
            <input type="checkbox" checked={f.silent === "1"} onChange={(e) => setF((x) => ({ ...x, silent: e.target.checked ? "1" : "" }))} /> Silently
          </label>
        )}
      </div>
      {fields.text && <Textarea rows={3} placeholder="New text (Markdown)" value={f.text ?? ""} onChange={set("text")} />}
      <div className="flex items-center justify-end gap-2">
        {armed && <span className="text-caption text-destructive">It cannot be undone. Click again to confirm.</span>}
        <Button size="sm" variant={armed ? "destructive" : "outline"} className="h-7 gap-1 text-xs" disabled={busy} onClick={submit} data-testid="telegram-manage-submit">
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wrench className="h-3 w-3" />} {armed ? "Confirm" : "Apply"}
        </Button>
      </div>
    </div>
  );
}
