/**
 * «File»: the computer's file system, for the person.
 *
 * - Disk usage of the listed directory's disk (warning above 85%, destructive above 95%), so a full
 *   disk is quick to see; «Calcola dimensioni» fills what is under each directory.
 * - Breadcrumbs, home (the VM user's home), a path to jump to; entries sortable by name, size and
 *   date, directories first; «volume» and «mount» badges.
 * - A file's preview (text; binary: download it); per entry download, rename / move, delete (a
 *   directory with what is in it only when asked); upload (several files, at most 25 MB each,
 *   asking before overwriting), new folder.
 * Never starts the computer: when it is off it says so.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import {
  ArrowDown, ArrowUp, Calculator, Download, File, FileSymlink, Folder, FolderPlus, HardDrive, Home, Loader2, Pencil, RefreshCw, Trash2, Upload, X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  MAX_UPLOAD_BYTES, computerOperatorApi, errorCode, type ComputerDirListing, type ComputerFileEntry, type ComputerFilePreview,
} from "@/lib/computer-operator-api";
import { cn } from "@/lib/utils";
import { ErrorLine, Notice } from "./computer-operator-shared";
import { errorMessage, humanSize, relativeIt } from "@/lib/computer-operator-utils";

type SortKey = "name" | "size" | "mtime";

type Pending =
  | { kind: "delete"; entry: ComputerFileEntry }
  | { kind: "move"; entry: ComputerFileEntry }
  | { kind: "mkdir" }
  | { kind: "overwrite"; files: File[] };

const join = (dir: string, name: string) => `${dir.replace(/\/+$/, "")}/${name}`;

/** "/home/user/x" → [["/", "/"], ["home", "/home"], ["user", "/home/user"], ["x", "/home/user/x"]]. */
function crumbs(path: string): Array<[string, string]> {
  const parts = path.split("/").filter(Boolean);
  const out: Array<[string, string]> = [["/", "/"]];
  parts.forEach((p, i) => out.push([p, `/${parts.slice(0, i + 1).join("/")}`]));
  return out;
}

const entrySize = (e: ComputerFileEntry) => e.totalSize ?? (e.type === "dir" ? -1 : e.size);

function sortEntries(entries: ComputerFileEntry[], key: SortKey, asc: boolean): ComputerFileEntry[] {
  const dir = asc ? 1 : -1;
  return [...entries].sort((a, b) => {
    const da = a.type === "dir" ? 0 : 1, db = b.type === "dir" ? 0 : 1;
    if (da !== db) return da - db;
    const by = key === "name" ? a.name.localeCompare(b.name)
      : key === "size" ? entrySize(a) - entrySize(b)
        : (Date.parse(a.mtime) || 0) - (Date.parse(b.mtime) || 0);
    return by * dir || a.name.localeCompare(b.name);
  });
}

function DiskBar({ disk }: { disk: NonNullable<ComputerDirListing["disk"]> }) {
  const pct = Math.min(100, Math.max(0, disk.usedPercent));
  const tone = pct > 95 ? "destructive" : pct > 85 ? "warning" : "ok";
  return (
    <div className="space-y-1" data-testid="computer-files-disk" data-tone={tone}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground"><HardDrive className="h-3.5 w-3.5" /> Disco <span className="font-mono">{disk.mount}</span></span>
        <span className={cn("tabular-nums", tone === "destructive" ? "text-destructive" : tone === "warning" ? "text-warning" : "text-foreground")}>
          {humanSize(disk.usedBytes)} di {humanSize(disk.sizeBytes)} usati ({Math.round(pct)}%) · {humanSize(disk.availBytes)} liberi
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-pill bg-muted" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Spazio usato sul disco">
        <div className={cn("h-full rounded-pill", tone === "destructive" ? "bg-destructive" : tone === "warning" ? "bg-warning" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
      {tone !== "ok" && (
        <p className={cn("text-caption", tone === "destructive" ? "text-destructive" : "text-warning")}>
          {tone === "destructive" ? "Il disco è quasi pieno: i programmi possono fallire. Libera spazio." : "Il disco si sta riempiendo."}
        </p>
      )}
    </div>
  );
}

function SortHeader({ label, k, sort, asc, onSort, className }: { label: string; k: SortKey; sort: SortKey; asc: boolean; onSort: (k: SortKey) => void; className?: string }) {
  const Icon = asc ? ArrowUp : ArrowDown;
  return (
    <th className={cn("px-2 py-1.5 font-medium", className)} aria-sort={sort === k ? (asc ? "ascending" : "descending") : "none"}>
      <button type="button" className="inline-flex items-center gap-1 hover:text-foreground" onClick={() => onSort(k)} data-testid={`computer-files-sort-${k}`}>
        {label}{sort === k && <Icon className="h-3 w-3" />}
      </button>
    </th>
  );
}

export function ComputerFilesTab({ computerId }: { computerId: string }) {
  const [listing, setListing] = useState<ComputerDirListing>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [machineOff, setMachineOff] = useState(false);
  const [jump, setJump] = useState("");
  const [sort, setSort] = useState<SortKey>("name");
  const [asc, setAsc] = useState(true);
  const [selected, setSelected] = useState<ComputerFileEntry | null>(null);
  const [preview, setPreview] = useState<ComputerFilePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async (path?: string, sizes = false) => {
    setLoading(true);
    setError(null);
    try {
      const l = await computerOperatorApi.list(computerId, { path, sizes });
      setListing(l);
      setJump(l.path);
      setMachineOff(false);
    } catch (e) {
      if (errorCode(e) === "MACHINE_OFF") setMachineOff(true);
      else setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [computerId]);

  useEffect(() => { void load(); }, [load]);

  const current = listing?.path;
  const reload = () => load(current);

  const onSort = (k: SortKey) => {
    if (k === sort) setAsc((a) => !a);
    else { setSort(k); setAsc(k === "name"); }
  };

  const entries = useMemo(() => (listing ? sortEntries(listing.entries, sort, asc) : []), [listing, sort, asc]);

  const select = async (entry: ComputerFileEntry) => {
    if (entry.type === "dir") { setSelected(null); setPreview(null); void load(entry.path); return; }
    setSelected(entry);
    setPreview(null);
    setPreviewError(null);
    setPreviewLoading(true);
    try { setPreview(await computerOperatorApi.preview(computerId, entry.path)); }
    catch (e) {
      // a link to a directory: open it
      if (entry.type === "link" && (e as { code?: string }).code === "IS_A_DIRECTORY") { setSelected(null); void load(entry.path); return; }
      setPreviewError(errorMessage(e));
    }
    finally { setPreviewLoading(false); }
  };

  const uploadFiles = async (files: File[], overwrite = false) => {
    if (!current || !files.length) return;
    setUploading(true);
    setError(null);
    const conflicts: File[] = [];
    const problems: string[] = [];
    let done = 0;
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) { problems.push(`${file.name}: supera i 25 MB`); continue; }
      try {
        await computerOperatorApi.upload(computerId, join(current, file.name), file, { overwrite });
        done++;
      } catch (e) {
        if (errorCode(e) === "CONFLICT" && !overwrite) conflicts.push(file);
        else problems.push(`${file.name}: ${errorMessage(e)}`);
      }
    }
    setUploading(false);
    if (problems.length) setError(problems.join(" · "));
    if (done) setNotice(`${done} ${done === 1 ? "file caricato" : "file caricati"}.`);
    if (conflicts.length) setPending({ kind: "overwrite", files: conflicts });
    if (done) void reload();
  };

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    void uploadFiles(files);
  };

  if (machineOff) {
    return (
      <div className="flex flex-col gap-2" data-testid="computer-files-tab">
        <Notice testId="computer-files-machine-off">Il computer non è acceso: avvialo per vedere i file.</Notice>
        <Button size="sm" variant="outline" className="w-fit" onClick={() => void load(current)} data-testid="computer-files-retry">
          <RefreshCw className="h-3.5 w-3.5" /> Riprova
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="computer-files-tab">
      {listing?.disk && <DiskBar disk={listing.disk} />}

      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" onClick={() => void load()} aria-label="Home" title="Home dell'utente" data-testid="computer-files-home">
          <Home className="h-3.5 w-3.5" />
        </Button>
        <Button size="sm" variant="outline" onClick={() => void reload()} disabled={loading} aria-label="Aggiorna" data-testid="computer-files-refresh">
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
        <Button size="sm" variant="outline" onClick={() => void load(current, true)} disabled={loading || !listing} data-testid="computer-files-sizes">
          <Calculator className="h-3.5 w-3.5" /> Calcola dimensioni
        </Button>
        <Button size="sm" variant="outline" onClick={() => fileInput.current?.click()} disabled={uploading || !listing} data-testid="computer-files-upload">
          {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />} Carica
        </Button>
        <Button size="sm" variant="outline" onClick={() => setPending({ kind: "mkdir" })} disabled={!listing} data-testid="computer-files-mkdir">
          <FolderPlus className="h-3.5 w-3.5" /> Nuova cartella
        </Button>
        <input ref={fileInput} type="file" multiple className="hidden" onChange={onPick} data-testid="computer-files-input" />
      </div>

      <form className="flex min-w-0 gap-1.5" onSubmit={(e: FormEvent) => { e.preventDefault(); if (jump.trim()) void load(jump.trim()); }}>
        <Input value={jump} onChange={(e) => setJump(e.target.value)} placeholder="/percorso/della/cartella" className="h-8 min-w-0 font-mono text-xs" aria-label="Vai al percorso" data-testid="computer-files-path" />
        <Button size="sm" type="submit" variant="secondary" disabled={loading}>Vai</Button>
      </form>

      {listing && (
        <nav className="flex min-w-0 flex-wrap items-center gap-0.5 text-xs" aria-label="Percorso" data-testid="computer-files-breadcrumbs">
          {crumbs(listing.path).map(([name, path], i, all) => (
            <span key={path} className="flex items-center gap-0.5">
              {i > 1 && <span className="text-muted-foreground">/</span>}
              <button type="button" onClick={() => void load(path)} disabled={i === all.length - 1}
                className={cn("rounded-xs px-1 font-mono hover:bg-muted", i === all.length - 1 ? "text-foreground" : "text-muted-foreground")}>
                {name}
              </button>
            </span>
          ))}
          {listing.sizes === "partial" && <span className="ml-2 text-warning">dimensioni parziali</span>}
        </nav>
      )}

      <ErrorLine error={error} testId="computer-files-error" />
      {notice && (
        <p className="flex items-center gap-1 text-xs text-success" role="status">
          {notice}
          <button type="button" onClick={() => setNotice(null)} aria-label="Chiudi"><X className="h-3 w-3" /></button>
        </p>
      )}

      {loading && !listing && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Caricamento…</p>}

      {listing && (
        <div className="max-h-96 min-w-0 overflow-auto rounded-control border" data-testid="computer-files-list">
          <table className="w-full min-w-0 text-xs">
            <thead className="sticky top-0 z-10 bg-card text-left text-muted-foreground">
              <tr className="border-b">
                <SortHeader label="Nome" k="name" sort={sort} asc={asc} onSort={onSort} />
                <SortHeader label="Dimensione" k="size" sort={sort} asc={asc} onSort={onSort} className="text-right" />
                <SortHeader label="Modificato" k="mtime" sort={sort} asc={asc} onSort={onSort} className="hidden sm:table-cell" />
                <th className="px-2 py-1.5"><span className="sr-only">Azioni</span></th>
              </tr>
            </thead>
            <tbody>
              {listing.parent && (
                <tr className="border-b hover:bg-muted/50">
                  <td colSpan={4} className="px-2 py-1.5">
                    <button type="button" className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground" onClick={() => void load(listing.parent)} data-testid="computer-files-up">
                      <Folder className="h-3.5 w-3.5" /> ..
                    </button>
                  </td>
                </tr>
              )}
              {entries.map((e) => {
                const Icon = e.type === "dir" ? Folder : e.type === "link" ? FileSymlink : File;
                const isVolume = !!e.volume || e.path === "/volumes" || e.path.startsWith("/volumes/");
                const isMount = !!e.mount || listing.mounts.includes(e.path);
                const size = e.totalSize ?? (e.type === "dir" ? undefined : e.size);
                return (
                  <tr key={e.path} className={cn("border-b last:border-b-0 hover:bg-muted/50", selected?.path === e.path && "bg-muted")} data-testid="computer-files-entry" data-type={e.type}>
                    <td className="max-w-0 px-2 py-1.5">
                      <button type="button" className="flex min-w-0 max-w-full items-center gap-1.5 text-left" onClick={() => void select(e)} title={e.target ? `${e.path} → ${e.target}` : e.path}>
                        <Icon className={cn("h-3.5 w-3.5 shrink-0", e.type === "dir" ? "text-primary" : "text-muted-foreground")} />
                        <span className="truncate">{e.name}</span>
                        {isVolume && <Badge variant="outline" className="shrink-0 border-info/30 text-micro text-info">volume</Badge>}
                        {isMount && <Badge variant="outline" className="shrink-0 text-micro">mount</Badge>}
                      </button>
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums text-muted-foreground">{size === undefined ? "—" : humanSize(size)}</td>
                    <td className="hidden whitespace-nowrap px-2 py-1.5 text-muted-foreground sm:table-cell" title={new Date(e.mtime).toLocaleString()}>{relativeIt(e.mtime)}</td>
                    <td className="whitespace-nowrap px-1 py-1 text-right">
                      {e.type !== "dir" && (
                        <Button size="icon" variant="ghost" className="h-7 w-7" asChild>
                          <a href={computerOperatorApi.downloadUrl(computerId, e.path)} download={e.name} aria-label={`Scarica ${e.name}`} data-testid="computer-files-download"><Download className="h-3.5 w-3.5" /></a>
                        </Button>
                      )}
                      <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setPending({ kind: "move", entry: e })} aria-label={`Rinomina o sposta ${e.name}`} data-testid="computer-files-move">
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive" onClick={() => setPending({ kind: "delete", entry: e })} aria-label={`Elimina ${e.name}`} data-testid="computer-files-delete">
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
              {!entries.length && (
                <tr><td colSpan={4} className="px-2 py-3 text-center text-muted-foreground">Cartella vuota</td></tr>
              )}
            </tbody>
          </table>
          {listing.truncated && <p className="border-t px-2 py-1.5 text-caption text-warning">Elenco troncato: la cartella ha troppi elementi.</p>}
        </div>
      )}

      {selected && (
        <div className="min-w-0 space-y-1.5 rounded-control border p-3" data-testid="computer-files-preview">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
            <span className="min-w-0 truncate font-mono">{selected.path}</span>
            {preview && <span className="text-muted-foreground">{humanSize(preview.size)} · {preview.mime}</span>}
            <span className="ml-auto flex items-center gap-1">
              <Button size="sm" variant="outline" className="h-7 text-xs" asChild>
                <a href={computerOperatorApi.downloadUrl(computerId, selected.path)} download={selected.name}><Download className="h-3.5 w-3.5" /> Scarica</a>
              </Button>
              <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setSelected(null); setPreview(null); }} aria-label="Chiudi anteprima"><X className="h-3.5 w-3.5" /></Button>
            </span>
          </div>
          {previewLoading && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Caricamento…</p>}
          <ErrorLine error={previewError} />
          {preview && (preview.binary
            ? <p className="text-xs text-muted-foreground">File binario: scaricalo.</p>
            : (
              <>
                <pre className="max-h-80 overflow-auto whitespace-pre rounded-control bg-muted/40 p-2 font-mono text-xs">{preview.text ?? ""}</pre>
                {preview.truncated && <p className="text-caption text-muted-foreground">Mostrato solo l'inizio del file: scaricalo per vederlo tutto.</p>}
              </>
            ))}
        </div>
      )}

      <FilesDialog
        key={pending ? `${pending.kind}:${"entry" in pending ? pending.entry.path : ""}` : "none"}
        pending={pending}
        current={current}
        computerId={computerId}
        onClose={() => setPending(null)}
        onDone={(msg) => { setPending(null); if (msg) setNotice(msg); if (selected && pending && pending.kind !== "mkdir" && pending.kind !== "overwrite" && pending.entry.path === selected.path) { setSelected(null); setPreview(null); } void reload(); }}
        onOverwrite={(files) => { setPending(null); void uploadFiles(files, true); }}
      />
    </div>
  );
}

function FilesDialog({ pending, current, computerId, onClose, onDone, onOverwrite }: {
  pending: Pending | null;
  current: string | undefined;
  computerId: string;
  onClose: () => void;
  onDone: (message?: string) => void;
  onOverwrite: (files: File[]) => void;
}) {
  // remounted for each pending action (key): the state starts from it
  const [value, setValue] = useState(() => (pending?.kind === "move" ? pending.entry.path : pending?.kind === "mkdir" && current ? join(current, "") : ""));
  const [flag, setFlag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!pending) return null;

  const run = async (fn: () => Promise<string | undefined>) => {
    setBusy(true);
    setError(null);
    try { onDone(await fn()); }
    catch (e) {
      const code = errorCode(e);
      setError(
        code === "CONFLICT" && pending.kind === "delete" ? "La cartella non è vuota: spunta «Elimina anche il contenuto» per eliminarla."
          : code === "CONFLICT" && pending.kind === "move" ? "Esiste già un elemento con questo percorso: spunta «Sovrascrivi» per sostituirlo."
            : code === "FORBIDDEN" ? `${errorMessage(e)} (cartella di sistema: non si può modificare)`
              : errorMessage(e),
      );
      setBusy(false);
    }
  };

  let title = "", description = "", confirm = "", destructive = false;
  let body: ReactNode = null;
  let action: () => void = () => {};
  switch (pending.kind) {
    case "delete": {
      const isDir = pending.entry.type === "dir";
      title = `Eliminare ${pending.entry.name}?`;
      description = isDir ? "La cartella viene eliminata dal computer. Non si può annullare." : "Il file viene eliminato dal computer. Non si può annullare.";
      confirm = "Elimina";
      destructive = true;
      body = isDir && (
        <label className="flex items-center gap-2 text-xs">
          <Checkbox checked={flag} onCheckedChange={(v) => setFlag(v === true)} data-testid="computer-files-recursive" />
          Elimina anche il contenuto
        </label>
      );
      action = () => void run(async () => { await computerOperatorApi.remove(computerId, pending.entry.path, { recursive: isDir && flag }); return `Eliminato ${pending.entry.name}.`; });
      break;
    }
    case "move":
      title = `Rinomina o sposta ${pending.entry.name}`;
      description = "Il nuovo percorso completo.";
      confirm = "Sposta";
      body = (
        <div className="space-y-2">
          <Input value={value} onChange={(e) => setValue(e.target.value)} className="font-mono text-xs" autoFocus data-testid="computer-files-move-to" />
          <label className="flex items-center gap-2 text-xs">
            <Checkbox checked={flag} onCheckedChange={(v) => setFlag(v === true)} /> Sovrascrivi se esiste
          </label>
        </div>
      );
      action = () => {
        const to = value.trim();
        if (!to || to === pending.entry.path) { onClose(); return; }
        void run(async () => { await computerOperatorApi.move(computerId, pending.entry.path, to, { overwrite: flag }); return `Spostato in ${to}.`; });
      };
      break;
    case "mkdir":
      title = "Nuova cartella";
      description = "Il percorso completo della cartella da creare.";
      confirm = "Crea";
      body = <Input value={value} onChange={(e) => setValue(e.target.value)} className="font-mono text-xs" autoFocus data-testid="computer-files-mkdir-path" />;
      action = () => {
        const path = value.trim().replace(/\/+$/, "");
        if (!path) return;
        void run(async () => { await computerOperatorApi.mkdir(computerId, path); return `Creata ${path}.`; });
      };
      break;
    case "overwrite":
      title = pending.files.length === 1 ? `${pending.files[0].name} esiste già` : `${pending.files.length} file esistono già`;
      description = "Sostituirli con quelli che stai caricando?";
      confirm = "Sovrascrivi";
      destructive = true;
      body = (
        <ul className="max-h-40 space-y-0.5 overflow-auto font-mono text-xs text-muted-foreground">
          {pending.files.map((f) => <li key={f.name} className="truncate">{f.name}</li>)}
        </ul>
      );
      action = () => onOverwrite(pending.files);
      break;
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md" data-testid="computer-files-dialog">
        <form onSubmit={(e) => { e.preventDefault(); action(); }} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {body}
          <ErrorLine error={error} testId="computer-files-dialog-error" />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Annulla</Button>
            <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={busy} data-testid="computer-files-dialog-confirm">
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {confirm}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
