/**
 * The map's search: what is on it (agents, computers, tasks, missions, data, connectors, files, skills, automations) and every
 * task of the instance (asked to the server as you type). Picking a result selects it on the map.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { usePolpo } from "@polpo-ai/react";
import { AlarmClock, BookOpen, Database, Flag, FolderOpen, ListChecks, Monitor, Plug, Search, User, Webhook, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WorldPick } from "./kit";
import { scheduleName, statusLabel, type WorldCtx } from "./world-describe";

interface Hit { pick: WorldPick; icon: LucideIcon; title: string; sub: string }

function matches(q: string, ...xs: Array<string | undefined>): boolean {
  return xs.some((x) => !!x && x.toLowerCase().includes(q));
}

export function WorldSearch({ ctx, onSelect }: { ctx: WorldCtx; onSelect: (p: WorldPick) => void }) {
  const { client } = usePolpo();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [remote, setRemote] = useState<{ q: string; hits: Hit[] }>({ q: "", hits: [] });
  const boxRef = useRef<HTMLDivElement>(null);
  const query = q.trim().toLowerCase();

  // every task of the instance, not only the board's: asked to the server
  useEffect(() => {
    if (query.length < 2) return;
    let live = true;
    const t = setTimeout(() => {
      client.getTasksPage({ q: query, limit: 8 })
        .then((page) => { if (live) setRemote({ q: query, hits: page.tasks.map((x) => ({ pick: { kind: "task", id: x.id }, icon: ListChecks, title: x.title, sub: `${x.assignTo} · ${statusLabel(x.status)}` })) }); })
        .catch(() => { if (live) setRemote({ q: query, hits: [] }); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [client, query]);

  const hits = useMemo<Hit[]>(() => {
    if (!query) return [];
    const out: Hit[] = [];
    for (const a of ctx.agents) if (matches(query, a.name, a.role)) out.push({ pick: { kind: "agent", id: a.name }, icon: User, title: a.name, sub: a.role ?? "agent" });
    for (const c of ctx.computers) if (matches(query, c.name, c.id)) out.push({ pick: { kind: "computer", id: c.id }, icon: Monitor, title: c.name, sub: "computer" });
    for (const m of ctx.missions) if (matches(query, m.name)) out.push({ pick: { kind: "mission", id: m.id }, icon: Flag, title: m.name, sub: `mission · ${m.status}` });
    for (const d of ctx.data) if (matches(query, d.name, d.id)) out.push({ pick: { kind: "data", id: d.id }, icon: Database, title: d.name, sub: `data · ${d.kind}` });
    for (const c of ctx.connectors) if (matches(query, c.name, c.id)) out.push({ pick: { kind: "connector", id: c.id }, icon: Plug, title: c.name, sub: "connector" });
    for (const r of ctx.files) if (matches(query, r.name, r.path)) out.push({ pick: { kind: "files", id: r.id }, icon: FolderOpen, title: r.name, sub: "files" });
    for (const k of ctx.skills) if (matches(query, k.name, k.description)) out.push({ pick: { kind: "place", id: "skills" }, icon: BookOpen, title: k.name, sub: `skill · ${k.assignedTo.length ? k.assignedTo.length + " agents" : "no agent"}` });
    for (const sc of ctx.schedules) { const n = scheduleName({ missions: ctx.missions }, sc); if (matches(query, n, sc.expression)) out.push({ pick: { kind: "schedule", id: sc.id }, icon: AlarmClock, title: n, sub: `schedule · ${sc.expression}` }); }
    for (const t of ctx.triggers) if (matches(query, t.name, t.id)) out.push({ pick: { kind: "trigger", id: t.id }, icon: Webhook, title: t.name, sub: "trigger" });
    for (const t of ctx.tasks) if (matches(query, t.title, t.id)) out.push({ pick: { kind: "task", id: t.id }, icon: ListChecks, title: t.title, sub: `${t.assignTo} · ${statusLabel(t.status)}` });
    const seen = new Set(out.map((h) => `${h.pick.kind}:${h.pick.id}`));
    for (const h of remote.q === query ? remote.hits : []) if (!seen.has(`task:${h.pick.id}`)) out.push(h);
    return out.slice(0, 14);
  }, [ctx.agents, ctx.computers, ctx.missions, ctx.data, ctx.connectors, ctx.tasks, ctx.files, ctx.skills, ctx.schedules, ctx.triggers, query, remote]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);

  const choose = (h: Hit) => { onSelect(h.pick); setOpen(false); };

  return (
    <div ref={boxRef} className="relative w-36 sm:w-56">
      <div className="flex h-7 items-center gap-1.5 rounded-pill border bg-card/90 px-2.5 text-xs backdrop-blur-surface focus-within:ring-1 focus-within:ring-ring">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <input
          value={q}
          onChange={(e) => { setQ(e.target.value); setActive(0); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(hits.length - 1, i + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
            else if (e.key === "Enter" && hits[active]) { e.preventDefault(); choose(hits[active]); }
            else if (e.key === "Escape") { e.stopPropagation(); setOpen(false); (e.target as HTMLInputElement).blur(); }
          }}
          placeholder="Find a task, agent, mission…"
          aria-label="Search the map"
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
        />
      </div>
      {open && query && (
        <div className="absolute right-0 top-9 z-30 max-h-80 w-80 overflow-y-auto rounded-lg border bg-popover/95 p-1 text-xs shadow-raised backdrop-blur-surface">
          {hits.length ? hits.map((h, i) => (
            <button
              key={`${h.pick.kind}:${h.pick.id}:${h.title}`}
              type="button"
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(h)}
              className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left", i === active && "bg-accent")}
            >
              <h.icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-medium">{h.title}</span>
              <span className="max-w-[45%] shrink-0 truncate text-muted-foreground">{h.sub}</span>
            </button>
          )) : <div className="px-2 py-1.5 text-muted-foreground">{query.length < 2 ? "Keep typing…" : "Nothing found."}</div>}
        </div>
      )}
    </div>
  );
}
