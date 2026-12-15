/**
 * Send on Telegram from the dashboard: to a group, topic or person the bots know, as Polpo or an
 * agent's bot: text, a photo / video / file (workspace path or https URL), a place, a contact card,
 * a poll or quiz, link buttons, a dice. POST /telegram/send (useTelegram).
 */
import { useState } from "react";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { useTelegram } from "@polpo-ai/react";
import { KINDS, composeTelegram, type Kind } from "@/lib/telegram-compose";

const selectClass = "h-8 rounded-md border border-input bg-background px-2 text-xs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export function TelegramComposer() {
  const { chats, send } = useTelegram();
  const [to, setTo] = useState("");
  const [agent, setAgent] = useState("");
  const [kind, setKind] = useState<Kind>("text");
  const [f, setF] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  if (!chats?.bots.length) return <p className="text-caption text-muted-foreground">No Telegram bot is running yet.</p>;

  const submit = async () => {
    setSending(true);
    try {
      const message = composeTelegram(kind, f);
      if (!to) throw new Error("Pick who to send it to");
      if (!message && !f.text?.trim()) throw new Error("Write the message");
      const r = await send({ to, ...(agent ? { agent } : {}), ...(message ? { message } : { text: f.text!.trim() }) });
      toast.success(`Sent to ${r.to.name ?? r.to.chatId}`);
      setF({});
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-2 text-xs" data-testid="telegram-composer">
      <div className="flex flex-wrap gap-1.5">
        <select aria-label="To" className={`${selectClass} min-w-40 flex-1`} value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">To…</option>
          {chats.chats.map((c) => <option key={c.id} value={c.id}>{c.name} · {c.kind}</option>)}
        </select>
        <select aria-label="As" className={selectClass} value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">As Polpo</option>
          {chats.bots.filter((b) => b.agent).map((b) => <option key={b.key} value={b.agent}>As {b.agent}</option>)}
        </select>
        <select aria-label="What" className={selectClass} value={kind} onChange={(e) => setKind(e.target.value as Kind)} data-testid="telegram-kind">
          {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </div>
      {kind === "text" && <Textarea rows={3} placeholder="Message (Markdown)" value={f.text ?? ""} onChange={set("text")} />}
      {kind === "media" && (
        <div className="flex flex-wrap gap-1.5">
          <select aria-label="Kind" className={selectClass} value={f.mediaKind ?? "photo"} onChange={set("mediaKind")}>
            {["photo", "video", "audio", "document", "animation", "sticker", "voice"].map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
          <Input className="h-8 flex-1 text-xs" placeholder="Workspace path or https URL" value={f.source ?? ""} onChange={set("source")} />
          <Input className="h-8 w-full text-xs" placeholder="Caption (optional)" value={f.caption ?? ""} onChange={set("caption")} />
        </div>
      )}
      {kind === "place" && (
        <div className="grid gap-1.5 sm:grid-cols-3">
          <Input className="h-8 text-xs" placeholder="Latitude, longitude" value={f.coords ?? ""} onChange={set("coords")} />
          <Input className="h-8 text-xs" placeholder="Name (optional)" value={f.title ?? ""} onChange={set("title")} />
          <Input className="h-8 text-xs" placeholder="Address (optional)" value={f.address ?? ""} onChange={set("address")} />
        </div>
      )}
      {kind === "contact" && (
        <div className="grid gap-1.5 sm:grid-cols-3">
          <Input className="h-8 text-xs" placeholder="+39 333 1234567" value={f.phone ?? ""} onChange={set("phone")} />
          <Input className="h-8 text-xs" placeholder="First name" value={f.firstName ?? ""} onChange={set("firstName")} />
          <Input className="h-8 text-xs" placeholder="Last name" value={f.lastName ?? ""} onChange={set("lastName")} />
        </div>
      )}
      {kind === "poll" && (
        <div className="space-y-1.5">
          <Input className="h-8 text-xs" placeholder="Question" value={f.question ?? ""} onChange={set("question")} />
          <Textarea rows={3} placeholder="Options, one per line (2–12)" value={f.options ?? ""} onChange={set("options")} />
          <div className="flex flex-wrap gap-1.5">
            <select aria-label="Answers" className={selectClass} value={f.multiple ?? ""} onChange={set("multiple")}>
              <option value="">One answer</option><option value="1">Several answers</option>
            </select>
            <Input className="h-8 w-48 text-xs" placeholder="Quiz: number of the right option" value={f.quizCorrect ?? ""} onChange={set("quizCorrect")} />
          </div>
        </div>
      )}
      {kind === "buttons" && (
        <div className="space-y-1.5">
          <Textarea rows={2} placeholder="Message (Markdown)" value={f.text ?? ""} onChange={set("text")} />
          <Textarea rows={3} placeholder={"One link per line: Text | https://link\nMini App: Text | app https://page"} value={f.links ?? ""} onChange={set("links")} />
        </div>
      )}
      {kind === "keyboard" && (
        <div className="space-y-1.5">
          <Textarea rows={2} placeholder="Message (Markdown)" value={f.text ?? ""} onChange={set("text")} />
          <Textarea rows={3} placeholder={"One row per line, buttons split by ;\n📍 Send my position | location ; 📇 My number | contact\nLater\n(empty: removes the keyboard)"} value={f.keys ?? ""} onChange={set("keys")} />
        </div>
      )}
      {kind === "invoice" && (
        <div className="space-y-1.5" data-testid="telegram-invoice">
          <Input placeholder="Title (up to 32 characters)" value={f.title ?? ""} onChange={set("title")} />
          <Textarea rows={2} placeholder="Description" value={f.description ?? ""} onChange={set("description")} />
          <div className="grid grid-cols-2 gap-1.5">
            <Input type="number" min={1} placeholder="Stars" value={f.stars ?? ""} onChange={set("stars")} />
            <Input placeholder="What it is for (optional)" value={f.payload ?? ""} onChange={set("payload")} />
          </div>
          <p className="text-caption text-muted-foreground">Needs Stars payments on in the channel settings.</p>
        </div>
      )}
      {kind === "dice" && (
        <select aria-label="Dice" className={selectClass} value={f.emoji ?? "🎲"} onChange={set("emoji")}>
          {["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"].map((e) => <option key={e} value={e}>{e}</option>)}
        </select>
      )}
      <div className="flex justify-end">
        <Button size="sm" className="h-8 text-xs" disabled={sending} onClick={() => void submit()} data-testid="telegram-send">
          {sending ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Send className="mr-1 h-3 w-3" />} Send
        </Button>
      </div>
    </div>
  );
}
