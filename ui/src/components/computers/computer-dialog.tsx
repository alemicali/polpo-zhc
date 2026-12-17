/**
 * Create / edit a computer. Shared by the Computers page and the agent's Computer tab, which
 * prefills it (`initial`: the agent's name as id and name) and adds its own fields (children).
 */
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NETWORK_MODES } from "@/lib/sandbox-api";
import { VaultRefPicker } from "@/components/vault/vault-ref-picker";
import {
  DEFAULT_DESKTOP_SIZE, DESKTOP_SIZE_PRESETS, EGRESS_POLICY_LABELS, EMPTY_COMPUTER_FORM, computerInput, computersApi, formFromComputer, validateComputerForm,
  type Computer, type ComputerForm, type ComputerKind,
} from "@/lib/computers-api";

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium">{label}</span>
      {children}
      {error ? <span className="block text-xs text-destructive">{error}</span> : hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

const selectClass = "h-9 w-full rounded-md border bg-transparent px-2 text-sm";

export function ComputerDialog({
  open, onOpenChange, editing, initial, existingIds, onSaved, children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: Computer;
  /** Prefill for a new computer. */
  initial?: Partial<ComputerForm>;
  existingIds: string[];
  /** Awaited before the dialog closes (e.g. to assign the new computer to an agent). */
  onSaved: (c: Computer) => void | Promise<void>;
  /** Extra fields above the buttons. */
  children?: ReactNode;
}) {
  const [form, setForm] = useState<ComputerForm>(editing ? formFromComputer(editing) : { ...EMPTY_COMPUTER_FORM, ...initial });
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const errors = validateComputerForm(form, existingIds, !!editing);
  const visible = showErrors ? errors : {};
  const set = <K extends keyof ComputerForm>(key: K, value: ComputerForm[K]) => setForm((f) => ({ ...f, [key]: value }));
  // the registry's computer images (Computers → Images): none listed when the server has none (or cannot say)
  const [images, setImages] = useState<Awaited<ReturnType<typeof computersApi.images>>>([]);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    computersApi.images().then((list) => { if (!cancelled) setImages(Array.isArray(list) ? list : []); }).catch(() => { if (!cancelled) setImages([]); });
    return () => { cancelled = true; };
  }, [open]);
  const chosen = images.find((i) => i.id === form.imageRef);

  const submit = async () => {
    if (Object.keys(errors).length) { setShowErrors(true); return; }
    setSaving(true);
    try {
      const saved = editing
        ? await computersApi.update(editing.id, computerInput(form, true))
        : await computersApi.create(computerInput(form) as never);
      toast.success(editing ? `Saved ${saved.name}` : `Created ${saved.name}`);
      if (saved.note) toast.info(saved.note);
      if (saved.warning) toast.warning(saved.warning);
      await onSaved(saved);
      onOpenChange(false);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const kind = form.kind;
  // a machine Polpo makes (Daytona, E2B): image, idle stop, network rule, sign-in copy; an SSH machine has none of them
  const managed = kind === "daytona" || kind === "e2b";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="shrink-0 border-b px-6 pb-4 pt-6 pr-12">
          <DialogTitle>{editing ? `Edit ${editing.name}` : "New computer"}</DialogTitle>
          <DialogDescription>
            {kind === "ssh"
              ? "An always-on Linux machine of yours (a VPS, a cloud VM) that agents reach over SSH. Polpo never stops, resets or deletes anything on it."
              : "A machine an agent keeps between chats and tasks: its files, installed tools and browser profile stay. It stops by itself when nobody uses it and is never deleted automatically."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
        <form className="space-y-4" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          {!editing && (
            <Field label="Id" hint="Lowercase letters, digits and -" error={visible.id}>
              <Input value={form.id} onChange={(e) => set("id", e.target.value.toLowerCase())} placeholder="nina" aria-invalid={!!visible.id} />
            </Field>
          )}
          <Field label="Name">
            <Input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder={form.id || "Nina"} />
          </Field>
          {!editing && (
            <Field label="Runs on">
              <select className={selectClass} value={kind} onChange={(e) => set("kind", e.target.value as ComputerKind)} aria-label="Runs on">
                <option value="daytona">Daytona (v0: stops when idle; v2: hibernates, wakes in a few seconds)</option>
                <option value="e2b">E2B (pauses when idle, memory kept)</option>
                <option value="ssh">SSH machine (an always-on server of yours, e.g. OVH)</option>
                <option value="host">This server</option>
              </select>
            </Field>
          )}
          {kind === "ssh" && (
            <div className="space-y-3" data-testid="computer-ssh-fields">
              <div className="grid grid-cols-[1fr_6rem] gap-2">
                <Field label="Host" hint="Host name or IP address" error={visible.sshHost}>
                  <Input value={form.sshHost} onChange={(e) => set("sshHost", e.target.value.trim())} placeholder="51.75.1.2" aria-label="Host" aria-invalid={!!visible.sshHost} data-testid="computer-ssh-host" />
                </Field>
                <Field label="Port" error={visible.sshPort}>
                  <Input inputMode="numeric" value={form.sshPort} onChange={(e) => set("sshPort", e.target.value)} placeholder="22" aria-label="Port" aria-invalid={!!visible.sshPort} />
                </Field>
              </div>
              <Field label="User" hint="The user Polpo logs in as. Empty: root" error={visible.sshUser}>
                <Input value={form.sshUser} onChange={(e) => set("sshUser", e.target.value.trim())} placeholder="root" aria-label="User" aria-invalid={!!visible.sshUser} />
              </Field>
              <div className="space-y-1">
                <span className="text-xs font-medium">Private key</span>
                <VaultRefPicker
                  value={form.sshKeyOwner && form.sshKeyService ? { owner: form.sshKeyOwner, service: form.sshKeyService } : null}
                  onChange={(ref) => setForm((f) => ({ ...f, sshKeyOwner: ref?.owner ?? "", sshKeyService: ref?.service ?? "" }))}
                  placeholder="The vault entry with the private key" aria-label="Private key vault entry"
                />
                {visible.sshKeyService
                  ? <span className="block text-xs text-destructive">{visible.sshKeyService}</span>
                  : <span className="block text-xs text-muted-foreground">An entry with a privateKey field (OpenSSH or PEM, no passphrase). The key stays on the server: it is never shown or sent to agents.</span>}
              </div>
              <Field label="Host key" hint="Optional: a known_hosts line, ssh-ed25519 AAAA… or SHA256:…. Empty: the key seen on the first connection is remembered and a different one is refused.">
                <Textarea rows={2} value={form.sshHostKey} onChange={(e) => set("sshHostKey", e.target.value)} placeholder="SHA256:…" aria-label="Host key" />
              </Field>
            </div>
          )}
          {managed && (images.length > 0 || form.imageRef) && (
            <div className="grid grid-cols-[1fr_8rem] gap-2" data-testid="computer-image-fields">
              <Field label="Computer image" hint={chosen ? chosen.description : "A ready-made image from Computers → Images, or none: the image by name below"}>
                <select className={selectClass} value={form.imageRef} onChange={(e) => set("imageRef", e.target.value)} aria-label="Computer image">
                  <option value="">None (by name)</option>
                  {form.imageRef && !chosen && <option value={form.imageRef}>{form.imageRef}</option>}
                  {images.map((i) => <option key={i.id} value={i.id}>{i.name}{i.production ? ` · ${i.production}` : " · not published"}</option>)}
                </select>
              </Field>
              {form.imageRef && (
                <Field label="Version" hint={`Empty: latest${chosen?.production ? ` (${chosen.production})` : ""}`} error={visible.imageRefVersion}>
                  <Input value={form.imageRefVersion} onChange={(e) => set("imageRefVersion", e.target.value)} placeholder="latest" aria-label="Image version" aria-invalid={!!visible.imageRefVersion} />
                </Field>
              )}
              {form.imageRef && (
                <p className="col-span-2 -mt-1 text-xs text-muted-foreground">
                  Build it on this computer's provider first (<Link className="underline" to={`/computers/images/${encodeURIComponent(form.imageRef)}`}>its page</Link>); it applies to a new machine (Reset).
                </p>
              )}
            </div>
          )}
          {kind === "daytona" && !form.imageRef && (
            <div className="grid grid-cols-[8rem_1fr] gap-2">
              <Field label="From">
                <select className={selectClass} value={form.imageKind} onChange={(e) => set("imageKind", e.target.value as "snapshot" | "image")} aria-label="From">
                  <option value="snapshot">Snapshot</option>
                  <option value="image">Docker image</option>
                </select>
              </Field>
              <Field label={form.imageKind === "snapshot" ? "Snapshot" : "Image"} hint={form.imageKind === "snapshot" ? "Daytona v0. Empty: the instance's (Settings → Sandbox)" : "v0: a Docker image (node:22); v2: an image of your Daytona project"}>
                <Input value={form.image} onChange={(e) => set("image", e.target.value)} placeholder={form.imageKind === "snapshot" ? "polpo-runner-…" : "node:22"} />
              </Field>
            </div>
          )}
          {kind === "e2b" && !form.imageRef && (
            <Field label="Template" hint="Empty: the instance's (Settings → Sandbox)">
              <Input value={form.image} onChange={(e) => set("image", e.target.value)} placeholder="polpo-runner-…" />
            </Field>
          )}
          {managed && (
            <div className="grid grid-cols-2 gap-2">
              <Field label="Stop after (idle minutes)" error={visible.idleStopMinutes}>
                <Input inputMode="numeric" value={form.idleStopMinutes} onChange={(e) => set("idleStopMinutes", e.target.value)} aria-invalid={!!visible.idleStopMinutes} />
              </Field>
              {kind === "daytona" && (
                <Field label="Archive after (days stopped)" hint="Daytona v0 only. Empty: Daytona's (7)" error={visible.autoArchiveDays}>
                  <Input inputMode="numeric" value={form.autoArchiveDays} onChange={(e) => set("autoArchiveDays", e.target.value)} aria-invalid={!!visible.autoArchiveDays} />
                </Field>
              )}
            </div>
          )}
          {managed && (
            <div className="space-y-2" data-testid="computer-network-fields">
              <Field label="Network" hint={NETWORK_MODES.find((m) => m.id === form.networkMode)?.description ?? "The agent's rule, else the instance's (Settings → Sandbox)"}>
                <select className={selectClass} value={form.networkMode} onChange={(e) => set("networkMode", e.target.value as ComputerForm["networkMode"])} aria-label="Network">
                  <option value="">Inherited (agent or instance)</option>
                  {NETWORK_MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
              </Field>
              {form.networkMode === "allowlist" && (
                <Field label="Allowed hosts" hint="One per line; *.example.com covers subdomains" error={visible.networkAllow}>
                  <Textarea rows={3} value={form.networkAllow} onChange={(e) => set("networkAllow", e.target.value)} placeholder={"github.com\n*.npmjs.org"} aria-label="Allowed hosts" aria-invalid={!!visible.networkAllow} />
                </Field>
              )}
            </div>
          )}
          {kind === "daytona" && (
            <div className="grid grid-cols-3 gap-2" data-testid="computer-resource-fields">
              <Field label="CPU" error={visible.cpus}>
                <Input inputMode="decimal" value={form.cpus} onChange={(e) => set("cpus", e.target.value)} placeholder="default" aria-label="CPU" aria-invalid={!!visible.cpus} />
              </Field>
              <Field label="Memory (GB)" error={visible.memoryGb}>
                <Input inputMode="decimal" value={form.memoryGb} onChange={(e) => set("memoryGb", e.target.value)} placeholder="default" aria-label="Memory (GB)" aria-invalid={!!visible.memoryGb} />
              </Field>
              <Field label="Disk (GB)" error={visible.diskGb}>
                <Input inputMode="decimal" value={form.diskGb} onChange={(e) => set("diskGb", e.target.value)} placeholder="default" aria-label="Disk (GB)" aria-invalid={!!visible.diskGb} />
              </Field>
              <p className="col-span-3 -mt-1 text-xs text-muted-foreground">With a Docker image (a snapshot has its own size). Size, image and network apply to a new machine (Reset); on Daytona v2 the network applies at the next start or wake.</p>
            </div>
          )}
          {kind !== "host" && (
            <Field label="Desktop size" hint="Its XFCE desktop and its agents' Chrome windows (live view). A running desktop keeps its size until the machine restarts." error={visible.desktopSize}>
              <Input value={form.desktopSize} onChange={(e) => set("desktopSize", e.target.value)} placeholder={DEFAULT_DESKTOP_SIZE} list="computer-desktop-sizes"
                aria-label="Desktop size" aria-invalid={!!visible.desktopSize} data-testid="computer-desktop-size" />
              <datalist id="computer-desktop-sizes">{DESKTOP_SIZE_PRESETS.map((s) => <option key={s} value={s} />)}</datalist>
            </Field>
          )}
          <Field
            label="Esecuzioni in parallelo su questo computer"
            hint="Quanti task e sessioni harness possono girare insieme qui, sommando tutti gli agenti che lo usano. Vuoto: senza limite (vale solo il massimo di ogni agente). Es. 2 per un PC con browser e 8 GB."
            error={visible.maxConcurrentRuns}
          >
            <Input inputMode="numeric" value={form.maxConcurrentRuns} onChange={(e) => set("maxConcurrentRuns", e.target.value)} placeholder="senza limite"
              aria-label="Esecuzioni in parallelo su questo computer" aria-invalid={!!visible.maxConcurrentRuns} data-testid="computer-max-concurrent-runs" />
          </Field>
          <Field
            label="Egress proxy"
            hint={kind === "host"
              ? "The browser of its agents goes out through this proxy (a name from settings.egressProxies)"
              : "Optional. Its browser goes out through this proxy, reached through Tailscale inside the VM (needs settings.tailscale and a SOCKS5 proxy on a tailnet address)"}
          >
            <Input value={form.egress} onChange={(e) => set("egress", e.target.value)} placeholder="home" />
          </Field>
          {kind !== "host" && !!form.egress.trim() && (
            <>
              <Field
                label="Uscita"
                hint={form.egressMode === "full"
                  ? "Tutto il traffico del computer (harness, shell, git, npm, script, browser) esce dal proxy. DNS e UDP che non è DNS escono diretti, IPv6 è bloccato; più lento della connessione diretta."
                  : "Solo il browser dei suoi agenti esce dal proxy; il resto esce dall'indirizzo del provider."}
              >
                <select className={selectClass} value={form.egressMode} onChange={(e) => set("egressMode", e.target.value as ComputerForm["egressMode"])}
                  aria-label="Uscita" data-testid="computer-egress-mode">
                  <option value="browser">Solo browser</option>
                  <option value="full">Tutto il computer</option>
                </select>
              </Field>
              <Field
                label="Se il proxy non risponde"
                hint="Blocca tutto: niente esce finché il proxy torna (restano tailnet, DNS e il controllo del provider). Esci diretto: esce dall'indirizzo del provider e rientra nel proxy quando torna. Metti in pausa i task: blocca e mette in pausa i task di questo computer, poi li riprende. Un profilo del browser con accessi fatti dal proxy non esce mai diretto."
              >
                <select className={selectClass} value={form.egressFailurePolicy} onChange={(e) => set("egressFailurePolicy", e.target.value as ComputerForm["egressFailurePolicy"])}
                  aria-label="Se il proxy non risponde" data-testid="computer-egress-policy">
                  <option value="">Predefinito ({form.egressMode === "full" ? "blocca tutto" : "esci diretto"}, salvo diversa impostazione generale)</option>
                  <option value="block">{EGRESS_POLICY_LABELS.block}</option>
                  <option value="direct">{EGRESS_POLICY_LABELS.direct}</option>
                  <option value="pause">{EGRESS_POLICY_LABELS.pause}</option>
                </select>
              </Field>
              {form.egressMode === "full" && (
                <Field
                  label="Domini diretti"
                  hint="Questi domini escono direttamente dall'indirizzo del provider invece che dal proxy, utile per upload e API troppo lenti sulla linea di casa. Uno per riga o separati da virgola: sitoinchat.it, oppure *.sitoinchat.it per tutti i sottodomini (il dominio stesso viene instradato diretto; elenca i sottodomini che contano, es. api.sitoinchat.it). Restano raggiungibili anche quando il proxy non risponde e il computer è bloccato. Al massimo 50."
                  error={visible.egressDirect}
                >
                  <Textarea rows={3} value={form.egressDirect} onChange={(e) => set("egressDirect", e.target.value)} placeholder={"sitoinchat.it\n*.sitoinchat.it"}
                    aria-label="Domini diretti" aria-invalid={!!visible.egressDirect} data-testid="computer-egress-direct" />
                </Field>
              )}
            </>
          )}
          {managed && (
            <Field
              label="Accessi conservati"
              hint="Il server tiene una copia cifrata degli accessi degli account CLI (Claude Code, Codex) e dei profili del browser di questo computer, e la rimette da sola quando la macchina viene ricreata dall'immagine (Recupera, Reset). Spento: nessuna copia (quella tenuta viene cancellata)."
            >
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={form.persistLogins} onChange={(e) => set("persistLogins", e.target.checked)} data-testid="computer-persist-logins" />
                Conserva gli accessi se la macchina viene ricreata
              </label>
            </Field>
          )}
          {!editing && kind !== "host" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.start} onChange={(e) => set("start", e.target.checked)} />
              {kind === "ssh" ? "Check the connection now" : "Create the machine now (otherwise on first use)"}
            </label>
          )}
          {children}
          <DialogFooter sticky>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{editing ? "Save" : "Create"}</Button>
          </DialogFooter>
        </form>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
