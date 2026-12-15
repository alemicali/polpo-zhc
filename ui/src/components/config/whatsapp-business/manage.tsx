/**
 * Managing a WhatsApp Business number from the channel's sheet: templates (create / edit / delete
 * with a JSON components editor, status, quality, category, rejection reason), the business
 * profile (about, description, address, email, websites, vertical, photo), the phone number
 * (quality, tier, name review; register, PIN, verification code, subscribe the app; the webhook
 * override for a Meta app shared by several instances), analytics (plain tables), Meta's account
 * updates, the blocked contacts, what people see when they open the chat (ice breakers, / commands,
 * welcome message), the QR codes / short links and the WhatsApp Flows (forms inside WhatsApp).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Ban, Copy, ExternalLink, ImageUp, KeyRound, Loader2, Pencil, Plus, QrCode, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  useWaAccountEvents, useWaAnalytics, useWaAutomation, useWaBlocked, useWaBusinessProfile, useWaBusinessStatus, useWaPhone, useWaQrCodes, useWaTemplates, useWaUsername, useWaFlows, useWaGroups, useWaCalling, useWaCoexistence, useWaCommerce,
  type WaBusinessAnalyticsKind, type WaBusinessAnalyticsQuery, type WaBusinessPhoneAction, type WaBusinessStatus, type WaBusinessTemplate,
  type WaBusinessTemplateDefinition, type WaBusinessGroup, type WaBusinessCallPermission, type WaBusinessFlow, type WaFlowCategory, type WaFlowValidationError,
} from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { cn } from "@/lib/utils";
import { Switch } from "@/components/ui/switch";
import { WA_FLOW_CATEGORIES, WA_FLOW_STARTER, flowJsonProblem, flowStatusTone } from "./wabiz-lib";
import { WA_PROFILE_VERTICALS, analyticsRows, automationProblem, componentsProblem, fileToBase64, formatBytes, qualityTone, templateNeeds, templateStatusTone } from "./wabiz-lib";

const TONE = {
  success: "border-success/30 bg-success/10 text-success",
  warning: "border-warning/30 bg-warning/10 text-warning",
  destructive: "border-destructive/30 bg-destructive/10 text-destructive",
  info: "border-info/30 bg-info/10 text-info",
  muted: "text-muted-foreground",
} as const;



function useRun() {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try {
      await fn();
      toast.success(done);
      return true;
    } catch (e) {
      toast.error((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

function Labeled({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label className="flex items-center justify-between gap-2 text-xs font-medium">{label}{hint}</label>
      {children}
    </div>
  );
}

const counter = (v: string, max: number) => <span className={cn("text-micro", v.length > max ? "text-destructive" : "text-muted-foreground")}>{v.length}/{max}</span>;

// ── Templates ────────────────────────────────────────────────────────

const STARTER_COMPONENTS = JSON.stringify([
  { type: "HEADER", format: "TEXT", text: "Order update" },
  { type: "BODY", text: "Hi {{1}}, your order {{2}} has shipped.", example: { body_text: [["Mario", "A-1234"]] } },
  { type: "FOOTER", text: "Reply STOP to opt out" },
  { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Thanks" }] },
], null, 2);


function TemplateEditor({ open, template, onOpenChange, create, edit }: {
  open: boolean;
  template?: WaBusinessTemplate;
  onOpenChange: (o: boolean) => void;
  create: (d: WaBusinessTemplateDefinition) => Promise<unknown>;
  edit: (id: string, patch: { components?: Array<Record<string, unknown>>; category?: WaBusinessTemplateDefinition["category"] }) => Promise<void>;
}) {
  const editing = !!template;
  const [name, setName] = useState(template?.name ?? "");
  const [language, setLanguage] = useState(template?.language ?? "it");
  const [category, setCategory] = useState<WaBusinessTemplateDefinition["category"]>((template?.category as WaBusinessTemplateDefinition["category"]) ?? "UTILITY");
  const [format, setFormat] = useState<"POSITIONAL" | "NAMED">(template?.parameterFormat ?? "POSITIONAL");
  const [allowChange, setAllowChange] = useState(true);
  const [json, setJson] = useState(template ? JSON.stringify(template.components, null, 2) : STARTER_COMPONENTS);
  const { busy, run } = useRun();
  const nameProblem = !editing && !/^[a-z0-9_]{1,512}$/.test(name) ? "Name: lowercase letters, digits and underscores" : undefined;
  const problem = nameProblem ?? (!editing && !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language) ? "Language: a code like it or en_US" : componentsProblem(json));
  const needs = useMemo(() => {
    try { return templateNeeds({ components: JSON.parse(json), parameterFormat: format, category }); } catch { return undefined; }
  }, [json, format, category]);
  const save = () => void run("save", async () => {
    const components = JSON.parse(json) as Array<Record<string, unknown>>;
    if (editing) await edit(template!.id!, { components, ...(category !== template!.category ? { category } : {}) });
    else await create({ name, language, category, components, parameterFormat: format, allowCategoryChange: allowChange });
  }, editing ? "Template sent back to review" : "Template submitted to Meta's review").then((ok) => { if (ok) onOpenChange(false); });
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl" data-testid="wabiz-template-editor">
        <SheetHeader>
          <SheetTitle>{editing ? `Edit ${template!.name} (${template!.language})` : "New template"}</SheetTitle>
          <SheetDescription>Meta reviews every new or edited template; its status comes back by webhook and on sync. Components follow Meta's format (HEADER, BODY, FOOTER, BUTTONS, CAROUSEL, LIMITED_TIME_OFFER) with examples for the variables.</SheetDescription>
        </SheetHeader>
        <div className="space-y-3 px-4 pb-4">
          <div className="grid grid-cols-2 gap-2">
            <Labeled label="Name"><Input className="h-8 font-mono text-xs" value={name} disabled={editing} onChange={(e) => setName(e.target.value)} data-testid="wabiz-tpl-name" /></Labeled>
            <Labeled label="Language"><Input className="h-8 font-mono text-xs" value={language} disabled={editing} onChange={(e) => setLanguage(e.target.value)} /></Labeled>
            <Labeled label="Category">
              <Select value={category} onValueChange={(v) => setCategory(v as WaBusinessTemplateDefinition["category"])}>
                <SelectTrigger className="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>{(["UTILITY", "MARKETING", "AUTHENTICATION"] as const).map((c) => <SelectItem key={c} value={c} className="text-xs">{c.toLowerCase()}</SelectItem>)}</SelectContent>
              </Select>
            </Labeled>
            <Labeled label="Variables">
              <Select value={format} disabled={editing} onValueChange={(v) => setFormat(v as "POSITIONAL" | "NAMED")}>
                <SelectTrigger className="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="POSITIONAL" className="text-xs">Positional ({"{{1}}"}, {"{{2}}"})</SelectItem>
                  <SelectItem value="NAMED" className="text-xs">Named ({"{{first_name}}"})</SelectItem>
                </SelectContent>
              </Select>
            </Labeled>
          </div>
          {!editing && (
            <label className="flex items-center gap-2 text-caption">
              <input type="checkbox" checked={allowChange} onChange={(e) => setAllowChange(e.target.checked)} /> Let Meta change the category when it does not match the content
            </label>
          )}
          <Labeled label="Components (JSON)">
            <Textarea rows={16} spellCheck={false} className="font-mono text-caption" value={json} onChange={(e) => setJson(e.target.value)} data-testid="wabiz-tpl-json" />
          </Labeled>
          {needs && !problem && (
            <p className="text-caption text-muted-foreground" data-testid="wabiz-tpl-editor-needs">
              Variables: {needs.body.length ? needs.body.map((n) => `{{${n}}}`).join(", ") : "none"}
              {needs.header ? ` · header ${needs.header.format.toLowerCase()}` : ""}
              {needs.buttons.length ? ` · ${needs.buttons.length} button${needs.buttons.length === 1 ? "" : "s"}` : ""}
              {needs.cards ? ` · ${needs.cards.length} cards` : ""}
            </p>
          )}
          <div className="flex items-center gap-2">
            {problem && <p className="min-w-0 flex-1 text-caption text-warning" data-testid="wabiz-tpl-editor-problem">{problem}</p>}
            <Button size="sm" className="ml-auto h-8 text-xs" disabled={!!problem || busy === "save"} onClick={save} data-testid="wabiz-tpl-save">
              {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : editing ? "Save and resubmit" : "Submit for review"}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function WaTemplatesManager({ channel }: { channel: string }) {
  const { templates, syncedAt, isLoading, error, sync, create, edit, remove } = useWaTemplates(channel);
  const { busy, run } = useRun();
  const [editor, setEditor] = useState<{ template?: WaBusinessTemplate } | null>(null);
  const [deleting, setDeleting] = useState<{ t: WaBusinessTemplate; all: boolean } | null>(null);
  return (
    <div className="space-y-2" data-testid="wabiz-templates">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-caption text-muted-foreground">{templates.length} templates{syncedAt ? ` · synced ${new Date(syncedAt).toLocaleString()}` : ""}</span>
        <Button size="sm" variant="outline" className="ml-auto h-7 gap-1 text-xs" disabled={busy === "sync"} onClick={() => void run("sync", sync, "Templates synced")}>
          {busy === "sync" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Sync
        </Button>
        <Button size="sm" className="h-7 gap-1 text-xs" onClick={() => setEditor({})}><Plus className="h-3.5 w-3.5" /> New template</Button>
      </div>
      {isLoading && !templates.length && <p className="text-caption text-muted-foreground">Loading…</p>}
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {templates.map((t) => {
        const needs = templateNeeds(t);
        const body = t.components.find((c) => c.type.toUpperCase() === "BODY")?.text;
        return (
          <div key={`${t.name}|${t.language}`} className="space-y-1 rounded-md border border-border/40 px-2.5 py-1.5" data-testid={`wabiz-template-${t.name}`}>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-caption font-medium">{t.name}</span>
              <span className="text-micro text-muted-foreground">{t.language}</span>
              <Badge variant="outline" className="font-normal">{t.category.toLowerCase()}</Badge>
              <Badge variant="outline" className={cn("font-normal", TONE[templateStatusTone(t.status)])}>{t.status.toLowerCase()}</Badge>
              {t.quality && <Badge variant="outline" className={cn("font-normal", TONE[qualityTone(t.quality)])}>quality {t.quality.toLowerCase()}</Badge>}
              <span className="ml-auto flex gap-0.5">
                <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Edit ${t.name}`} disabled={!t.id} onClick={() => setEditor({ template: t })}><Pencil className="h-3.5 w-3.5" /></Button>
                <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" aria-label={`Delete ${t.name}`} onClick={() => setDeleting({ t, all: !t.id })}><Trash2 className="h-3.5 w-3.5" /></Button>
              </span>
            </div>
            {body && <p className="line-clamp-2 text-caption text-muted-foreground">{body}</p>}
            <p className="text-micro text-muted-foreground">
              {needs.body.length ? `${needs.named ? "named" : "positional"}: ${needs.body.map((n) => `{{${n}}}`).join(" ")}` : "no body variables"}
              {needs.header ? ` · header ${needs.header.format.toLowerCase()}` : ""}
              {needs.buttons.length ? ` · buttons ${needs.buttons.map((b) => b.type.toLowerCase()).join(", ")}` : ""}
              {needs.cards ? ` · carousel ${needs.cards.length}` : ""}
            </p>
            {t.rejectedReason && <p className="text-caption text-destructive">Rejected: {t.rejectedReason}</p>}
          </div>
        );
      })}
      {editor && <TemplateEditor open onOpenChange={(o) => { if (!o) setEditor(null); }} {...(editor.template ? { template: editor.template } : {})} create={create} edit={edit} />}
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => { if (!o) setDeleting(null); }}
        title={deleting ? `Delete ${deleting.t.name}${deleting.all ? "" : ` (${deleting.t.language})`}?` : ""}
        description={deleting?.all ? "Every language of this template is deleted at Meta. Its name cannot be reused for 30 days." : "Only this language is deleted at Meta. The name cannot be reused for 30 days."}
        confirmLabel="Delete" destructive loading={busy === "delete"}
        onConfirm={() => { const d = deleting!; void run("delete", () => remove(d.t.name, d.all ? undefined : d.t.id), "Template deleted").then(() => setDeleting(null)); }} />
    </div>
  );
}

// ── Profile ──────────────────────────────────────────────────────────

export function WaProfileEditor({ channel, canUploadPhoto }: { channel: string; canUploadPhoto: boolean }) {
  const { profile, isLoading, error, update } = useWaBusinessProfile(channel);
  const [draft, setDraft] = useState<{ about: string; description: string; address: string; email: string; website1: string; website2: string; vertical: string } | null>(null);
  const [photo, setPhoto] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { busy, run } = useRun();
  if (isLoading && !profile) return <p className="text-caption text-muted-foreground">Loading the profile…</p>;
  if (error && !profile) return <p className="text-caption text-destructive">{error.message}</p>;
  const d = draft ?? {
    about: profile?.about ?? "", description: profile?.description ?? "", address: profile?.address ?? "", email: profile?.email ?? "",
    website1: profile?.websites?.[0] ?? "", website2: profile?.websites?.[1] ?? "", vertical: profile?.vertical ?? "UNDEFINED",
  };
  const set = (patch: Partial<typeof d>) => setDraft({ ...d, ...patch });
  const photoProblem = photo && !["image/jpeg", "image/png"].includes(photo.type) ? "The photo must be JPEG or PNG" : photo && photo.size > 5 * 1024 * 1024 ? "The photo can be at most 5 MB" : undefined;
  const problem = d.about.length > 139 ? "About: at most 139 characters" : d.description.length > 512 ? "Description: at most 512 characters"
    : d.address.length > 256 ? "Address: at most 256 characters" : d.email.length > 128 ? "Email: at most 128 characters"
      : d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email) ? "Email: not an address" : [d.website1, d.website2].some((w) => w && !/^https?:\/\//.test(w)) ? "Websites start with http:// or https://" : photoProblem;
  const save = () => void run("save", async () => {
    const websites = [d.website1, d.website2].map((w) => w.trim()).filter(Boolean);
    await update({
      about: d.about, description: d.description, address: d.address, email: d.email, websites, vertical: d.vertical,
      ...(photo ? { photo: { data: await fileToBase64(photo), mimeType: photo.type, filename: photo.name } } : {}),
    });
    setDraft(null);
    setPhoto(null);
  }, "Profile saved");
  return (
    <div className="space-y-2" data-testid="wabiz-profile">
      <div className="flex items-center gap-3">
        {profile?.profilePictureUrl
          ? <img src={profile.profilePictureUrl} alt="Profile" className="h-14 w-14 rounded-avatar border object-cover" />
          : <div className="h-14 w-14 rounded-avatar border bg-muted/40" />}
        <div className="space-y-1">
          <input ref={fileRef} type="file" accept="image/jpeg,image/png" className="hidden" data-testid="wabiz-profile-photo" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
          <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" disabled={!canUploadPhoto} onClick={() => fileRef.current?.click()}><ImageUp className="h-3.5 w-3.5" /> {photo ? `${photo.name} (${formatBytes(photo.size)})` : "Change photo"}</Button>
          {!canUploadPhoto && <p className="text-micro text-muted-foreground">Set the Meta app's id (settings) to upload a photo.</p>}
        </div>
      </div>
      <Labeled label="About" hint={counter(d.about, 139)}><Input className="h-8 text-xs" value={d.about} onChange={(e) => set({ about: e.target.value })} data-testid="wabiz-profile-about" /></Labeled>
      <Labeled label="Description" hint={counter(d.description, 512)}><Textarea rows={3} className="text-small" value={d.description} onChange={(e) => set({ description: e.target.value })} /></Labeled>
      <div className="grid grid-cols-2 gap-2">
        <Labeled label="Address" hint={counter(d.address, 256)}><Input className="h-8 text-xs" value={d.address} onChange={(e) => set({ address: e.target.value })} /></Labeled>
        <Labeled label="Email"><Input className="h-8 text-xs" value={d.email} onChange={(e) => set({ email: e.target.value })} data-testid="wabiz-profile-email" /></Labeled>
        <Labeled label="Website"><Input className="h-8 text-xs" placeholder="https://" value={d.website1} onChange={(e) => set({ website1: e.target.value })} /></Labeled>
        <Labeled label="Second website"><Input className="h-8 text-xs" placeholder="https://" value={d.website2} onChange={(e) => set({ website2: e.target.value })} /></Labeled>
        <Labeled label="Industry">
          <Select value={d.vertical} onValueChange={(v) => set({ vertical: v })}>
            <SelectTrigger className="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>{WA_PROFILE_VERTICALS.map((v) => <SelectItem key={v} value={v} className="text-xs">{v.toLowerCase().replace(/_/g, " ")}</SelectItem>)}</SelectContent>
          </Select>
        </Labeled>
      </div>
      <div className="flex items-center gap-2">
        {problem && <p className="min-w-0 flex-1 text-caption text-warning" data-testid="wabiz-profile-problem">{problem}</p>}
        <Button size="sm" className="ml-auto h-8 text-xs" disabled={!!problem || busy === "save" || (!draft && !photo)} onClick={save} data-testid="wabiz-profile-save">
          {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save profile"}
        </Button>
      </div>
    </div>
  );
}

// ── Phone number ─────────────────────────────────────────────────────

const PHONE_FIELDS: Array<[keyof NonNullable<WaBusinessStatus["phone"]>, string]> = [
  ["displayPhoneNumber", "Number"], ["verifiedName", "Display name"], ["nameStatus", "Name review"], ["newNameStatus", "New name review"],
  ["qualityRating", "Quality rating"], ["messagingLimitTier", "Messaging limit"], ["codeVerificationStatus", "Verification"], ["throughput", "Throughput"],
  ["platformType", "Platform"], ["accountMode", "Mode"], ["officialBusinessAccount", "Official business account"],
];

export function WaPhonePanel({ channel, status }: { channel: string; status: WaBusinessStatus }) {
  const [checkWebhook, setCheckWebhook] = useState(false);
  const { webhook, isLoading, error, setOverride, action } = useWaPhone(channel, { loadWebhook: checkWebhook });
  const { busy, run } = useRun();
  const [pin, setPin] = useState("");
  const [code, setCode] = useState("");
  const [method, setMethod] = useState<"SMS" | "VOICE">("SMS");
  const [codeLanguage, setCodeLanguage] = useState("it");
  const [deregister, setDeregister] = useState(false);
  const phone = status.phone;
  const pinOk = /^\d{6}$/.test(pin);
  const doAction = (a: WaBusinessPhoneAction, done: string) => run(a.action, () => action(a), done);
  return (
    <div className="space-y-3" data-testid="wabiz-phone">
      {phone ? (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-caption">
          {PHONE_FIELDS.filter(([k]) => phone[k]).map(([k, label]) => (
            <div key={k} className="flex min-w-0 items-center gap-1.5">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className={cn("min-w-0 truncate", k === "qualityRating" && TONE[qualityTone(phone[k])])} data-testid={`wabiz-phone-${k}`}>{String(phone[k])}</dd>
            </div>
          ))}
          <div className="col-span-2 text-micro text-muted-foreground">Checked {new Date(phone.checkedAt).toLocaleString()} (Test above reads it again)</div>
        </dl>
      ) : <p className="text-caption text-muted-foreground">Run Test above to read the number's quality, tier and name review from Meta.</p>}

      <div className="space-y-2">
        <p className="text-xs font-medium">Registration and two-step verification</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Input className="h-8 w-32 font-mono text-xs" inputMode="numeric" maxLength={6} placeholder="6-digit PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} data-testid="wabiz-phone-pin" />
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={!pinOk || !!busy} onClick={() => void doAction({ action: "register", pin }, "Number registered")}>Register</Button>
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={!pinOk || !!busy} onClick={() => void doAction({ action: "set_pin", pin }, "Two-step PIN set")}>Set PIN</Button>
          <Button size="sm" variant="ghost" className="h-8 text-xs text-destructive hover:text-destructive" disabled={!!busy} onClick={() => setDeregister(true)}>Deregister</Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Select value={method} onValueChange={(v) => setMethod(v as "SMS" | "VOICE")}>
            <SelectTrigger className="h-8 w-24 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="SMS" className="text-xs">SMS</SelectItem><SelectItem value="VOICE" className="text-xs">Voice</SelectItem></SelectContent>
          </Select>
          <Input className="h-8 w-20 font-mono text-xs" value={codeLanguage} onChange={(e) => setCodeLanguage(e.target.value)} aria-label="Language of the code message" />
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={!!busy} onClick={() => void doAction({ action: "request_code", method, language: codeLanguage }, "Code requested")}>Request code</Button>
          <Input className="h-8 w-28 font-mono text-xs" inputMode="numeric" placeholder="Code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={!/^\d{4,8}$/.test(code) || !!busy} onClick={() => void doAction({ action: "verify_code", code }, "Number verified")}>Verify</Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={!!busy} onClick={() => void doAction({ action: "subscribe_app" }, "App subscribed to the account's webhooks")}>Subscribe the app</Button>
          <span className="text-micro text-muted-foreground">Without it no message reaches the webhook.</span>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium">Webhook for this number (one Meta app shared by several instances)</p>
        <p className="text-micro text-muted-foreground">Point this number's deliveries at this instance with its own callback, instead of the app's. Routes to other instances are in the channel's settings.</p>
        {!checkWebhook ? (
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setCheckWebhook(true)} data-testid="wabiz-webhook-check">Check at Meta</Button>
        ) : isLoading && !webhook ? <p className="text-caption text-muted-foreground">Reading Meta's configuration…</p>
          : error && !webhook ? <p className="text-caption text-destructive">{error.message}</p>
            : webhook && (
              <div className="space-y-1 text-caption" data-testid="wabiz-webhook">
                <p><span className="text-muted-foreground">Here:</span> <span className="font-mono">{webhook.callbackUrl ?? "POLPO_PUBLIC_URL not set"}</span></p>
                <p><span className="text-muted-foreground">App callback:</span> <span className="font-mono">{webhook.current.application ?? "—"}</span></p>
                <p><span className="text-muted-foreground">Account override:</span> <span className="font-mono">{webhook.current.whatsappBusinessAccount ?? "—"}</span></p>
                <p><span className="text-muted-foreground">This number's override:</span> <span className="font-mono">{webhook.current.phoneNumber ?? "none"}</span>
                  {webhook.callbackUrl && webhook.current.phoneNumber === webhook.callbackUrl && <Badge variant="outline" className={cn("ml-1.5 font-normal", TONE.success)}>points here</Badge>}</p>
                <div className="flex gap-1.5 pt-1">
                  <Button size="sm" variant="outline" className="h-7 text-xs" disabled={!webhook.callbackUrl || busy === "override"} onClick={() => void run("override", () => setOverride(true), "This number now delivers here")}>Point it here</Button>
                  <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={!webhook.current.phoneNumber || busy === "override"} onClick={() => void run("override", () => setOverride(false), "Override removed")}>Remove the override</Button>
                </div>
              </div>
            )}
      </div>
      <ConfirmDialog open={deregister} onOpenChange={setDeregister} title="Deregister the number?"
        description="The number stops working with the Cloud API until it is registered again (with the PIN). Messages are not received meanwhile."
        confirmLabel="Deregister" destructive loading={busy === "deregister"}
        onConfirm={() => void doAction({ action: "deregister" }, "Number deregistered").then(() => setDeregister(false))} />
    </div>
  );
}

// ── Analytics ────────────────────────────────────────────────────────


const cell = (k: string, v: unknown) => {
  if ((k === "start" || k === "end") && typeof v === "number") return new Date(v * 1000).toLocaleDateString();
  if (k === "clicked" && Array.isArray(v)) return String(v.reduce((n, c) => n + Number((c as { count?: unknown }).count ?? 0), 0));
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(4);
  if (v && typeof v === "object") return JSON.stringify(v);
  return String(v ?? "");
};

const GRANULARITY: Record<WaBusinessAnalyticsKind, string[]> = { messages: ["DAY", "HALF_HOUR", "MONTH"], pricing: ["DAILY", "HALF_HOUR", "MONTHLY"], templates: ["DAILY"] };
const DIMENSIONS = ["PRICING_CATEGORY", "PRICING_TYPE", "COUNTRY", "PHONE", "TIER"];

export function WaAnalyticsPanel({ channel }: { channel: string }) {
  const { templates } = useWaTemplates(channel);
  const [kind, setKind] = useState<WaBusinessAnalyticsKind>("messages");
  const [days, setDays] = useState("30");
  const [granularity, setGranularity] = useState("DAY");
  const [dimensions, setDimensions] = useState<string[]>(["PRICING_CATEGORY"]);
  const [templateIds, setTemplateIds] = useState<string[]>([]);
  const [query, setQuery] = useState<WaBusinessAnalyticsQuery>();
  const { data, isLoading, error } = useWaAnalytics(channel, query);
  const rows = useMemo(() => analyticsRows(data), [data]);
  const columns = useMemo(() => [...new Set(rows.flatMap((r) => Object.keys(r)))], [rows]);
  const withIds = templates.filter((t) => t.id);
  const load = () => {
    const end = Math.floor(Date.now() / 1000);
    const start = end - Number(days) * 86_400;
    setQuery({ kind, start, end, granularity, ...(kind === "pricing" && dimensions.length ? { dimensions } : {}), ...(kind === "templates" ? { templateIds } : {}) });
  };
  return (
    <div className="space-y-2" data-testid="wabiz-analytics">
      <div className="flex flex-wrap items-center gap-1.5">
        <Select value={kind} onValueChange={(v) => { const k = v as WaBusinessAnalyticsKind; setKind(k); setGranularity(GRANULARITY[k][0]!); }}>
          <SelectTrigger className="h-8 w-32 text-xs" aria-label="What"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="messages" className="text-xs">Messages</SelectItem>
            <SelectItem value="pricing" className="text-xs">Pricing</SelectItem>
            <SelectItem value="templates" className="text-xs">Templates</SelectItem>
          </SelectContent>
        </Select>
        <Select value={days} onValueChange={setDays}>
          <SelectTrigger className="h-8 w-32 text-xs" aria-label="Period"><SelectValue /></SelectTrigger>
          <SelectContent>{["1", "7", "30", "90"].map((d) => <SelectItem key={d} value={d} className="text-xs">Last {d} day{d === "1" ? "" : "s"}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={granularity} onValueChange={setGranularity}>
          <SelectTrigger className="h-8 w-32 text-xs" aria-label="Granularity"><SelectValue /></SelectTrigger>
          <SelectContent>{GRANULARITY[kind].map((g) => <SelectItem key={g} value={g} className="text-xs">{g.toLowerCase().replace("_", " ")}</SelectItem>)}</SelectContent>
        </Select>
        <Button size="sm" className="h-8 text-xs" disabled={kind === "templates" && !templateIds.length} onClick={load} data-testid="wabiz-analytics-load">
          {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Show"}
        </Button>
      </div>
      {kind === "pricing" && (
        <div className="flex flex-wrap gap-1">
          {DIMENSIONS.map((d) => {
            const on = dimensions.includes(d);
            return <Button key={d} size="sm" variant={on ? "default" : "outline"} className="h-6 text-micro" aria-pressed={on} onClick={() => setDimensions(on ? dimensions.filter((x) => x !== d) : [...dimensions, d])}>{d.toLowerCase().replace("_", " ")}</Button>;
          })}
        </div>
      )}
      {kind === "templates" && (
        <div className="flex flex-wrap gap-1">
          {withIds.length === 0 && <span className="text-caption text-muted-foreground">Sync the templates first.</span>}
          {withIds.map((t) => {
            const on = templateIds.includes(t.id!);
            return <Button key={t.id} size="sm" variant={on ? "default" : "outline"} className="h-6 text-micro" aria-pressed={on} disabled={!on && templateIds.length >= 10}
              onClick={() => setTemplateIds(on ? templateIds.filter((x) => x !== t.id) : [...templateIds, t.id!])}>{t.name} · {t.language}</Button>;
          })}
        </div>
      )}
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {query && !isLoading && !error && rows.length === 0 && <p className="text-caption text-muted-foreground">No data for this period.</p>}
      {rows.length > 0 && (
        <div className="max-h-80 overflow-auto rounded-md border border-border/40">
          <Table data-testid="wabiz-analytics-table">
            <TableHeader><TableRow>{columns.map((c) => <TableHead key={c} className="text-micro">{c.replace(/_/g, " ")}</TableHead>)}</TableRow></TableHeader>
            <TableBody>
              {rows.map((r, i) => <TableRow key={i}>{columns.map((c) => <TableCell key={c} className="text-caption">{cell(c, r[c])}</TableCell>)}</TableRow>)}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="text-micro text-muted-foreground">Conversation analytics were retired by Meta: messages, pricing and template metrics are what remains.</p>
    </div>
  );
}

// ── Account updates, blocked ─────────────────────────────────────────

export function WaAccountEventsList({ channel }: { channel: string }) {
  const { events, isLoading, error, refetch } = useWaAccountEvents(channel, 100);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-1.5" data-testid="wabiz-account-events">
      <div className="flex items-center gap-2">
        <span className="text-caption text-muted-foreground">Quality and tier changes, display name reviews, template status / quality / category, capabilities, alerts.</span>
        <Button size="icon" variant="ghost" className="ml-auto h-7 w-7" aria-label="Reload" onClick={() => void refetch()}>{isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}</Button>
      </div>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {!isLoading && !events.length && <p className="text-caption text-muted-foreground">No account updates yet.</p>}
      {events.map((e) => (
        <button key={e.id} type="button" className="w-full rounded-md border border-border/40 px-2.5 py-1.5 text-left hover:bg-muted/30" onClick={() => setOpen(open === e.id ? null : e.id)} data-testid="wabiz-account-event">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono font-normal">{e.field}</Badge>
            <span className="min-w-0 flex-1 text-caption">{e.summary}</span>
            <span className="text-micro text-muted-foreground">{new Date(e.at).toLocaleString()}</span>
          </div>
          {open === e.id && <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-micro text-muted-foreground">{JSON.stringify(e.value, null, 2)}</pre>}
        </button>
      ))}
    </div>
  );
}

export function WaBlockedList({ channel }: { channel: string }) {
  const { blocked, isLoading, error, block, unblock } = useWaBlocked(channel);
  const [numbers, setNumbers] = useState("");
  const { busy, run } = useRun();
  const list = numbers.split(/[\s,]+/).map((x) => x.replace(/[^\d]/g, "")).filter(Boolean);
  const check = async (r: { failed: Array<{ user: string; error: string }> }) => { if (r.failed.length) throw new Error(r.failed.map((f) => `${f.user}: ${f.error}`).join("; ")); };
  return (
    <div className="space-y-2" data-testid="wabiz-blocked">
      <p className="text-caption text-muted-foreground">Blocked contacts cannot write to the number and get nothing from it. Meta blocks only people who wrote in the last 24 hours.</p>
      <div className="flex items-center gap-1.5">
        <Input className="h-8 font-mono text-xs" placeholder="393331234567, 393339876543" value={numbers} onChange={(e) => setNumbers(e.target.value)} data-testid="wabiz-block-input" />
        <Button size="sm" variant="outline" className="h-8 gap-1 text-xs" disabled={!list.length || busy === "block"} onClick={() => void run("block", async () => check(await block(list)), "Blocked").then((ok) => { if (ok) setNumbers(""); })}>
          <Ban className="h-3.5 w-3.5" /> Block
        </Button>
      </div>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {isLoading && !blocked.length && <p className="text-caption text-muted-foreground">Loading…</p>}
      {!isLoading && !error && !blocked.length && <p className="text-caption text-muted-foreground">Nobody is blocked.</p>}
      {blocked.map((u) => (
        <div key={u} className="flex items-center gap-2 rounded-md border border-border/40 px-2.5 py-1 text-caption" data-testid={`wabiz-blocked-${u}`}>
          <span className="font-mono">{u}</span>
          <Button size="sm" variant="ghost" className="ml-auto h-7 text-xs" disabled={busy === u} onClick={() => void run(u, async () => check(await unblock([u])), `${u} unblocked`)}>Unblock</Button>
        </div>
      ))}
    </div>
  );
}

// ── Chat start: ice breakers, / commands, welcome message ────────────

export function WaAutomationEditor({ channel }: { channel: string }) {
  const { automation, isLoading, error, update } = useWaAutomation(channel);
  const [draft, setDraft] = useState<{ welcome: boolean | undefined; prompts: string[]; commands: Array<{ name: string; description: string }> } | null>(null);
  const { busy, run } = useRun();
  if (isLoading && !automation) return <p className="text-caption text-muted-foreground">Loading…</p>;
  if (error && !automation) return <p className="text-caption text-destructive">{error.message}</p>;
  const d = draft ?? { welcome: automation?.welcomeMessage, prompts: automation?.prompts ?? [], commands: automation?.commands ?? [] };
  const set = (patch: Partial<typeof d>) => setDraft({ ...d, ...patch });
  const problem = automationProblem(d);
  const save = () => void run("save", async () => {
    await update({ prompts: d.prompts.map((p) => p.trim()), commands: d.commands.map((c) => ({ name: c.name.trim().replace(/^\//, ""), description: c.description.trim() })), ...(d.welcome !== undefined ? { welcomeMessage: d.welcome } : {}) });
    setDraft(null);
  }, "Saved: people see it the next time they open the chat");
  return (
    <div className="space-y-3" data-testid="wabiz-automation">
      <p className="text-caption text-muted-foreground">What people see when they open the chat. A tapped ice breaker or a typed command reaches the agent as a message.</p>
      <div className="flex items-center gap-2 rounded-md border border-border/40 px-2.5 py-2">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium">Welcome message</p>
          <p className="text-micro text-muted-foreground">{d.welcome === undefined ? "Meta does not say whether it is on: set it once to know." : "The agent greets whoever opens the chat for the first time."}</p>
        </div>
        <Switch checked={!!d.welcome} onCheckedChange={(v) => set({ welcome: v })} data-testid="wabiz-automation-welcome" />
      </div>
      <Labeled label="Ice breakers" hint={<span className="text-micro text-muted-foreground">{d.prompts.length}/4</span>}>
        <div className="space-y-1.5">
          {d.prompts.map((p, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <Input className="h-8 text-xs" value={p} maxLength={80} placeholder="Do you deliver today?" onChange={(e) => set({ prompts: d.prompts.map((x, j) => (j === i ? e.target.value : x)) })} data-testid={`wabiz-prompt-${i}`} />
              <Button size="icon" variant="ghost" className="h-8 w-8 shrink-0" aria-label="Remove" onClick={() => set({ prompts: d.prompts.filter((_, j) => j !== i) })}><Trash2 className="h-3.5 w-3.5" /></Button>
            </div>
          ))}
          {d.prompts.length < 4 && <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={() => set({ prompts: [...d.prompts, ""] })} data-testid="wabiz-prompt-add"><Plus className="h-3.5 w-3.5" /> Ice breaker</Button>}
        </div>
      </Labeled>
      <Labeled label="Commands" hint={<span className="text-micro text-muted-foreground">{d.commands.length}/30</span>}>
        <div className="space-y-1.5">
          {d.commands.map((c, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <div className="flex h-8 w-40 shrink-0 items-center rounded-md border border-input pl-2 text-xs">
                <span className="text-muted-foreground">/</span>
                <input className="h-full min-w-0 flex-1 bg-transparent pr-2 font-mono outline-none" value={c.name.replace(/^\//, "")} maxLength={32} placeholder="orari" onChange={(e) => set({ commands: d.commands.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} data-testid={`wabiz-command-name-${i}`} />
              </div>
              <Input className="h-8 text-xs" value={c.description} maxLength={256} placeholder="Opening hours" onChange={(e) => set({ commands: d.commands.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)) })} data-testid={`wabiz-command-desc-${i}`} />
              <Button size="icon" variant="ghost" className="h-8 w-8 shrink-0" aria-label="Remove" onClick={() => set({ commands: d.commands.filter((_, j) => j !== i) })}><Trash2 className="h-3.5 w-3.5" /></Button>
            </div>
          ))}
          {d.commands.length < 30 && <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={() => set({ commands: [...d.commands, { name: "", description: "" }] })} data-testid="wabiz-command-add"><Plus className="h-3.5 w-3.5" /> Command</Button>}
        </div>
      </Labeled>
      <div className="flex items-center gap-2">
        {draft && problem && <p className="min-w-0 flex-1 text-caption text-warning" data-testid="wabiz-automation-problem">{problem}</p>}
        <Button size="sm" className="ml-auto h-8 text-xs" disabled={!draft || !!problem || busy === "save"} onClick={save} data-testid="wabiz-automation-save">
          {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save"}
        </Button>
      </div>
    </div>
  );
}

// ── Username ─────────────────────────────────────────────────────────

const USERNAME_RE = /^[a-z0-9._]{3,35}$/;

export function WaUsernamePanel({ channel }: { channel: string }) {
  const { username, suggestions, isLoading, error, set, remove } = useWaUsername(channel);
  const [draft, setDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { busy, run } = useRun();
  const value = draft.trim().replace(/^@/, "");
  const problem = value && !USERNAME_RE.test(value) ? "3–35 characters: lowercase letters, digits, dots, underscores" : undefined;
  return (
    <div className="space-y-2 rounded-md border border-border/40 p-2.5" data-testid="wabiz-username">
      <div className="flex items-center gap-2">
        <p className="text-xs font-medium">Username</p>
        {username?.username
          ? <span className="font-mono text-xs" data-testid="wabiz-username-current">@{username.username}</span>
          : <span className="text-caption text-muted-foreground">{isLoading ? "Loading…" : "None yet"}</span>}
        {username?.status && <Badge variant="outline" className={cn("font-normal", username.status === "approved" ? TONE.success : TONE.muted)}>{username.status}</Badge>}
        {username?.username && <Button size="sm" variant="ghost" className="ml-auto h-7 text-xs text-destructive" onClick={() => setConfirmDelete(true)}>Delete</Button>}
      </div>
      <p className="text-micro text-muted-foreground">People find the number and write to it by username, without the phone number. At most 2 changes in 14 days.</p>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      <div className="flex items-center gap-1.5">
        <Input className="h-8 font-mono text-xs" placeholder="@pizzeria_da_mario" value={draft} onChange={(e) => setDraft(e.target.value)} data-testid="wabiz-username-input" />
        <Button size="sm" variant="outline" className="h-8 shrink-0 text-xs" disabled={!value || !!problem || busy === "set"} data-testid="wabiz-username-set"
          onClick={() => void run("set", () => set(value), `@${value} saved`).then((ok) => { if (ok) setDraft(""); })}>
          {busy === "set" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Set"}
        </Button>
      </div>
      {problem && <p className="text-caption text-warning">{problem}</p>}
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-micro text-muted-foreground">Reserved for you:</span>
          {suggestions.map((s) => <Button key={s} size="sm" variant="ghost" className="h-6 px-1.5 font-mono text-micro" onClick={() => setDraft(s)}>@{s}</Button>)}
        </div>
      )}
      <ConfirmDialog open={confirmDelete} onOpenChange={setConfirmDelete} title="Delete the username?"
        description="People will no longer find the number by it, and it can be taken by someone else." confirmLabel="Delete" destructive
        onConfirm={() => { setConfirmDelete(false); void run("delete", () => remove(), "Username deleted"); }} />
    </div>
  );
}

// ── QR codes / short links ───────────────────────────────────────────

export function WaQrCodesPanel({ channel }: { channel: string }) {
  const { qrCodes, isLoading, error, create, update, remove } = useWaQrCodes(channel);
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState<{ code: string; message: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const { busy, run } = useRun();
  const copy = (url: string) => void navigator.clipboard?.writeText(url).then(() => toast.success("Link copied"), () => toast.error("Could not copy"));
  return (
    <div className="space-y-2" data-testid="wabiz-qr">
      <p className="text-caption text-muted-foreground">A QR code or link opens the chat with a message already typed: for menus, flyers, the shop window. They never expire.</p>
      <div className="flex items-center gap-1.5">
        <Input className="h-8 text-xs" maxLength={140} placeholder="Ciao! Vorrei prenotare un tavolo" value={message} onChange={(e) => setMessage(e.target.value)} data-testid="wabiz-qr-message" />
        <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1 text-xs" disabled={!message.trim() || busy === "create"} data-testid="wabiz-qr-create"
          onClick={() => void run("create", () => create(message.trim()), "QR code created").then((ok) => { if (ok) setMessage(""); })}>
          {busy === "create" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <QrCode className="h-3.5 w-3.5" />} Create
        </Button>
      </div>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {isLoading && !qrCodes.length && <p className="text-caption text-muted-foreground">Loading…</p>}
      {!isLoading && !error && !qrCodes.length && <p className="text-caption text-muted-foreground">No QR codes yet.</p>}
      {qrCodes.map((q) => (
        <div key={q.code} className="space-y-1.5 rounded-md border border-border/40 px-2.5 py-2 text-caption" data-testid={`wabiz-qr-${q.code}`}>
          <div className="flex items-start gap-2">
            {q.qrImageUrl && <img src={q.qrImageUrl} alt={`QR code ${q.code}`} className="h-16 w-16 shrink-0 rounded-sm border bg-background object-contain" />}
            <div className="min-w-0 flex-1">
              {editing?.code === q.code
                ? <Input className="h-7 text-xs" maxLength={140} value={editing.message} onChange={(e) => setEditing({ code: q.code, message: e.target.value })} autoFocus />
                : <p className="break-words">"{q.prefilledMessage}"</p>}
              <a href={q.deepLinkUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-micro text-muted-foreground hover:underline">{q.deepLinkUrl}<ExternalLink className="h-3 w-3" /></a>
            </div>
          </div>
          <div className="flex items-center justify-end gap-1">
            {editing?.code === q.code ? (
              <>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setEditing(null)}>Cancel</Button>
                <Button size="sm" className="h-7 text-xs" disabled={!editing.message.trim() || busy === q.code} onClick={() => void run(q.code, () => update(q.code, editing.message.trim()), "QR code updated").then((ok) => { if (ok) setEditing(null); })}>Save</Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => copy(q.deepLinkUrl)}><Copy className="h-3.5 w-3.5" /> Copy link</Button>
                {q.qrImageUrl && <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" asChild><a href={q.qrImageUrl} target="_blank" rel="noreferrer"><QrCode className="h-3.5 w-3.5" /> Image</a></Button>}
                <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => setEditing({ code: q.code, message: q.prefilledMessage })}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
                <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs text-destructive" onClick={() => setDeleting(q.code)} data-testid={`wabiz-qr-delete-${q.code}`}><Trash2 className="h-3.5 w-3.5" /></Button>
              </>
            )}
          </div>
        </div>
      ))}
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => { if (!o) setDeleting(null); }}
        title="Delete this QR code?"
        description="Its link and printed QR codes stop working. This cannot be undone."
        confirmLabel="Delete"
        destructive
        onConfirm={() => { const code = deleting!; setDeleting(null); void run(code, () => remove(code), "QR code deleted"); }}
      />
    </div>
  );
}

// ── WhatsApp Business app on the same number ─────────────────────────

export function WaCoexistencePanel({ channel }: { channel: string }) {
  const { coexistence, isLoading, error, sync } = useWaCoexistence(channel);
  const { busy, run } = useRun();
  const [asking, setAsking] = useState<"contacts" | "history" | null>(null);
  if (isLoading && !coexistence) return null;
  if (error || !coexistence) return null;
  const c = coexistence.sync.contacts;
  const h = coexistence.sync.history;
  return (
    <div className="space-y-2 rounded-md border border-border/40 p-2.5" data-testid="wabiz-coexistence">
      <div className="flex items-center gap-2">
        <p className="text-xs font-medium">WhatsApp Business app</p>
        <Badge variant="outline" className={cn("font-normal", coexistence.onBizApp ? TONE.success : TONE.muted)}>{coexistence.onBizApp ? "also on the app" : "API only"}</Badge>
      </div>
      {coexistence.onBizApp ? (
        <>
          <p className="text-micro text-muted-foreground">Messages written from the app show in the conversations; the agent stays quiet in that chat for {coexistence.pauseAgentMinutes} min (business.coexistence.pauseAgentMinutes). Groups, calls and broadcast lists stay in the app.</p>
          <div className="space-y-1 text-caption">
            <div className="flex items-center gap-2" data-testid="wabiz-coex-contacts">
              <span className="min-w-0 flex-1">Contacts: {c?.lastAt ? `${c.added} synced` : c?.requestedAt ? "requested, waiting for Meta" : "not synced"}</span>
              {!c?.requestedAt && <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy === "contacts"} onClick={() => setAsking("contacts")}>Sync</Button>}
            </div>
            <div className="flex items-center gap-2" data-testid="wabiz-coex-history">
              <span className="min-w-0 flex-1">Chat history: {h?.declined ? "the business declined to share it" : h?.lastAt ? `${h.messages} messages, ${h.progress ?? 0}%` : h?.requestedAt ? "requested, waiting for Meta" : "not synced"}</span>
              {!h?.requestedAt && <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy === "history"} onClick={() => setAsking("history")}>Sync</Button>}
            </div>
          </div>
        </>
      ) : <p className="text-micro text-muted-foreground">To use the WhatsApp Business app and Polpo on the same number, onboard the number with Embedded Signup's "WhatsApp Business app" option.</p>}
      <ConfirmDialog open={!!asking} onOpenChange={(o) => { if (!o) setAsking(null); }} title={asking === "history" ? "Bring in the chat history?" : "Bring in the app's contacts?"}
        description={asking === "history" ? "Up to 6 months of one-to-one chats, kept in the conversations and never answered. Meta allows it once, within 24 hours of onboarding; the business confirms it in the app." : "Names and usernames for the conversations. Meta allows it once, within 24 hours of onboarding."}
        confirmLabel="Sync" onConfirm={() => { const w = asking!; setAsking(null); void run(w, () => sync(w), "Requested: Meta sends it in a moment"); }} />
    </div>
  );
}

// ── Commerce and Direct Send ─────────────────────────────────────────

export function WaCommercePanel({ channel, directSend }: { channel: string; directSend?: boolean }) {
  const { commerce, error, update, generatedTemplates } = useWaCommerce(channel);
  const { busy, run } = useRun();
  const [generated, setGenerated] = useState<WaBusinessTemplate[] | null>(null);
  return (
    <div className="space-y-2 rounded-md border border-border/40 p-2.5" data-testid="wabiz-commerce">
      <p className="text-xs font-medium">Shop in the chat</p>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {commerce && (["catalogVisible", "cartEnabled"] as const).map((k) => (
        <label key={k} className="flex items-center justify-between gap-2 text-xs">
          {k === "catalogVisible" ? "Show the catalog (store button)" : "Cart"}
          <Switch checked={commerce[k]} disabled={busy === k} data-testid={`wabiz-commerce-${k}`}
            onCheckedChange={(v) => void run(k, () => update({ [k]: v }), "Saved")} />
        </label>
      ))}
      <div className="border-t border-border/40 pt-2">
        <div className="flex items-center gap-2">
          <p className="text-xs font-medium">Direct Send</p>
          <Badge variant="outline" className={cn("font-normal", directSend ? TONE.success : TONE.muted)}>{directSend ? "on" : "off"}</Badge>
          {directSend && <Button size="sm" variant="ghost" className="ml-auto h-7 text-xs" disabled={busy === "gen"} data-testid="wabiz-direct-generated"
            onClick={() => void run("gen", async () => setGenerated(await generatedTemplates()), "Loaded")}>Templates Meta made</Button>}
        </div>
        <p className="text-micro text-muted-foreground">Utility messages outside the window without a template — Meta makes the template. Needs a messaging limit of 100,000 (business.directSend).</p>
        {generated && (generated.length
          ? generated.map((t) => <div key={`${t.name}-${t.language}`} className="flex items-center gap-2 text-caption"><span className="min-w-0 flex-1 truncate font-mono">{t.name}</span><span className="text-muted-foreground">{t.language}</span><Badge variant="outline" className={cn("font-normal", TONE[templateStatusTone(t.status)])}>{t.status.toLowerCase()}</Badge></div>)
          : <p className="text-caption text-muted-foreground">None yet.</p>)}
      </div>
    </div>
  );
}

// ── Calls ────────────────────────────────────────────────────────────

const WEEK = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const;
const WEEK_LABEL: Record<string, string> = { MONDAY: "Mon", TUESDAY: "Tue", WEDNESDAY: "Wed", THURSDAY: "Thu", FRIDAY: "Fri", SATURDAY: "Sat", SUNDAY: "Sun" };
type HoursRow = { dayOfWeek: string; openTime: string; closeTime: string };

export function WaCallingPanel({ channel }: { channel: string }) {
  const { settings, isLoading, error, update, permission } = useWaCalling(channel);
  const { busy, run } = useRun();
  const [hours, setHours] = useState<HoursRow[] | null>(null);
  const [tz, setTz] = useState<string | null>(null);
  const [sipHost, setSipHost] = useState<string | null>(null);
  const [who, setWho] = useState("");
  const [perm, setPerm] = useState<WaBusinessCallPermission | null>(null);
  const on = settings?.status === "ENABLED";
  const rows = hours ?? settings?.callHours?.weeklyOperatingHours ?? [];
  const zone = tz ?? settings?.callHours?.timezoneId ?? "Europe/Rome";
  const hoursOn = settings?.callHours?.status === "ENABLED";
  const host = sipHost ?? settings?.sip?.servers?.[0]?.hostname ?? "";
  const toggle = (key: string, body: Parameters<typeof update>[0], said: string) => void run(key, () => update(body), said);
  const setRow = (i: number, patch: Partial<HoursRow>) => setHours(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const hhmm = (v: string) => v.replace(":", "");
  const shown = (v: string) => (v.length === 4 ? `${v.slice(0, 2)}:${v.slice(2)}` : v);
  return (
    <div className="space-y-3" data-testid="wabiz-calling">
      <p className="text-caption text-muted-foreground">Voice calls on the number (Calling API). Calls show in the conversation. To answer them a voice engine (forward) or a SIP server is needed; needs a messaging limit of 2,000+, and WhatsApp apps can take a few days to show changes.</p>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {isLoading && !settings && <p className="text-caption text-muted-foreground">Loading…</p>}
      {settings && (
        <>
          <div className="space-y-1.5 rounded-md border border-border/40 p-2.5">
            {([
              ["status", "Calls on", on, (v: boolean) => toggle("status", { status: v ? "ENABLED" : "DISABLED" }, v ? "Calls on" : "Calls off")],
              ["icon", "Call button in the chat", settings.callIconVisibility !== "DISABLE_ALL", (v: boolean) => toggle("icon", { callIconVisibility: v ? "DEFAULT" : "DISABLE_ALL" }, "Call button changed")],
              ["callback", "Ask callers for permission to call them back", settings.callbackPermissionStatus === "ENABLED", (v: boolean) => toggle("callback", { callbackPermissionStatus: v ? "ENABLED" : "DISABLED" }, "Saved")],
            ] as const).map(([key, label, value, set]) => (
              <label key={key} className="flex items-center justify-between gap-2 text-xs">
                {label}
                <Switch checked={value} disabled={busy === key || (key !== "status" && !on)} onCheckedChange={set} data-testid={`wabiz-calling-${key}`} />
              </label>
            ))}
            <p className="text-micro text-muted-foreground" data-testid="wabiz-calling-incoming">
              Incoming calls here: {settings.onIncoming === "forward" ? `forwarded to ${settings.forwardUrl}` : settings.onIncoming === "reject" ? "rejected" : "left to ring (voicemail or SIP)"} — set in the channel's settings (business.calling).
            </p>
          </div>
          <div className="space-y-1.5 rounded-md border border-border/40 p-2.5" data-testid="wabiz-calling-hours">
            <div className="flex items-center gap-2">
              <p className="text-xs font-medium">Call hours</p>
              <Badge variant="outline" className={cn("font-normal", hoursOn ? TONE.success : TONE.muted)}>{hoursOn ? "on" : "always open"}</Badge>
              {hoursOn && <Button size="sm" variant="ghost" className="ml-auto h-7 text-xs" disabled={busy === "hours"} onClick={() => void run("hours", () => update({ callHours: { status: "DISABLED" } }), "Call hours off")}>Turn off</Button>}
            </div>
            <Input className="h-8 text-xs" value={zone} onChange={(e) => setTz(e.target.value)} placeholder="Europe/Rome" aria-label="Time zone" />
            {rows.map((r, i) => (
              <div key={i} className="flex items-center gap-1.5 text-caption">
                <Select value={r.dayOfWeek} onValueChange={(v) => setRow(i, { dayOfWeek: v })}>
                  <SelectTrigger className="h-7 w-20 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>{WEEK.map((d) => <SelectItem key={d} value={d} className="text-xs">{WEEK_LABEL[d]}</SelectItem>)}</SelectContent>
                </Select>
                <Input type="time" className="h-7 w-24 text-xs" value={shown(r.openTime)} onChange={(e) => setRow(i, { openTime: hhmm(e.target.value) })} aria-label="Opens" />
                <Input type="time" className="h-7 w-24 text-xs" value={shown(r.closeTime)} onChange={(e) => setRow(i, { closeTime: hhmm(e.target.value) })} aria-label="Closes" />
                <Button size="sm" variant="ghost" className="h-7 px-1.5" onClick={() => setHours(rows.filter((_, j) => j !== i))} aria-label="Remove"><Trash2 className="h-3.5 w-3.5" /></Button>
              </div>
            ))}
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => setHours([...rows, { dayOfWeek: "MONDAY", openTime: "0900", closeTime: "1800" }])}><Plus className="h-3.5 w-3.5" /> Range</Button>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setHours(WEEK.slice(0, 5).map((d) => ({ dayOfWeek: d, openTime: "0900", closeTime: "1800" })))}>Mon–Fri 9–18</Button>
              <Button size="sm" variant="outline" className="ml-auto h-7 text-xs" disabled={!on || !rows.length || busy === "hours"} data-testid="wabiz-calling-hours-save"
                onClick={() => void run("hours", async () => { await update({ callHours: { status: "ENABLED", timezoneId: zone.trim(), weeklyOperatingHours: rows } }); setHours(null); }, "Call hours saved")}>Save hours</Button>
            </div>
          </div>
          <div className="space-y-1.5 rounded-md border border-border/40 p-2.5">
            <div className="flex items-center gap-2">
              <p className="text-xs font-medium">SIP server</p>
              <Badge variant="outline" className={cn("font-normal", settings.sip?.status === "ENABLED" ? TONE.success : TONE.muted)}>{settings.sip?.status === "ENABLED" ? "on" : "off"}</Badge>
            </div>
            <p className="text-micro text-muted-foreground">Calls go to your SIP server (TLS, port 5061) — e.g. a voice agent provider — instead of the API.</p>
            <div className="flex items-center gap-1.5">
              <Input className="h-8 font-mono text-xs" placeholder="sip.example.com" value={host} onChange={(e) => setSipHost(e.target.value)} data-testid="wabiz-calling-sip" />
              <Button size="sm" variant="outline" className="h-8 shrink-0 text-xs" disabled={!on || !host.trim() || busy === "sip"}
                onClick={() => void run("sip", () => update({ sip: { status: "ENABLED", servers: [{ hostname: host.trim(), port: 5061 }] } }), "SIP on")}>Use</Button>
              {settings.sip?.status === "ENABLED" && <Button size="sm" variant="ghost" className="h-8 shrink-0 text-xs" disabled={busy === "sip"} onClick={() => void run("sip", () => update({ sip: { status: "DISABLED" } }), "SIP off")}>Turn off</Button>}
            </div>
          </div>
          <div className="space-y-1.5 rounded-md border border-border/40 p-2.5">
            <p className="text-xs font-medium">May we call them?</p>
            <div className="flex items-center gap-1.5">
              <Input className="h-8 text-xs" placeholder="+39 333 …" value={who} onChange={(e) => setWho(e.target.value)} data-testid="wabiz-calling-who" />
              <Button size="sm" variant="outline" className="h-8 shrink-0 text-xs" disabled={!who.trim() || busy === "perm"} data-testid="wabiz-calling-check"
                onClick={() => void run("perm", async () => setPerm(await permission(who.trim())), "Checked")}>Check</Button>
            </div>
            {perm && (
              <p className="text-caption" data-testid="wabiz-calling-permission">
                {perm.status === "no_permission" ? "No permission yet: ask with a call permission request." : `Permission ${perm.status}${perm.expiresAt ? ` until ${new Date(perm.expiresAt).toLocaleDateString()}` : ""}.`}
                {perm.actions.filter((a) => a.limits.length).map((a) => ` ${a.action === "start_call" ? "Calls" : "Requests"}: ${a.limits.map((l) => `${l.used}/${l.max}`).join(", ")}.`).join("")}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ── Groups ───────────────────────────────────────────────────────────

function WaGroupDetail({ channel, group, onClose }: { channel: string; group: WaBusinessGroup; onClose: () => void }) {
  const { get, inviteLink, removeParticipants, answerJoinRequests, update } = useWaGroups(channel);
  const [g, setG] = useState<WaBusinessGroup>(group);
  const [subject, setSubject] = useState(group.subject ?? "");
  const [confirmReset, setConfirmReset] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const { busy, run } = useRun();
  useEffect(() => { void get(group.id).then(setG, (e: Error) => toast.error(e.message)); }, [get, group.id]);
  const copy = (url: string) => void navigator.clipboard?.writeText(url).then(() => toast.success("Link copied"), () => toast.error("Could not copy"));
  const who = (p: { waId?: string; userId?: string; username?: string }) => (p.username ? `@${p.username}` : p.waId ?? p.userId ?? "?");
  return (
    <div className="space-y-2 rounded-md border border-border/40 p-2.5" data-testid="wabiz-group-detail">
      <div className="flex items-center gap-1.5">
        <Input className="h-8 text-xs" maxLength={128} value={subject} onChange={(e) => setSubject(e.target.value)} data-testid="wabiz-group-subject" />
        <Button size="sm" variant="outline" className="h-8 shrink-0 text-xs" disabled={!subject.trim() || subject === g.subject || busy === "subject"}
          onClick={() => void run("subject", async () => { await update(g.id, { subject: subject.trim() }); setG({ ...g, subject: subject.trim() }); }, "Subject changed")}>Save</Button>
        <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={onClose}>Close</Button>
      </div>
      {g.suspended && <p className="text-caption text-destructive">Meta suspended this group.</p>}
      <div className="flex items-center gap-1.5 text-caption">
        {g.inviteLink
          ? <a href={g.inviteLink} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate font-mono text-micro text-info hover:underline" data-testid="wabiz-group-link">{g.inviteLink}</a>
          : <span className="min-w-0 flex-1 text-muted-foreground">No invite link yet</span>}
        {g.inviteLink && <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => copy(g.inviteLink!)}><Copy className="h-3.5 w-3.5" /> Copy</Button>}
        <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => setConfirmReset(true)}><RefreshCw className="h-3.5 w-3.5" /> New link</Button>
      </div>
      <p className="text-micro text-muted-foreground">People join only by the link (send it in a chat, or with the "Group invite" template). Up to 8 participants.</p>
      <div className="space-y-1">
        <p className="text-xs font-medium">Participants ({g.participantCount ?? g.participants?.length ?? 0})</p>
        {(g.participants ?? []).map((p) => (
          <div key={p.userId ?? p.waId} className="flex items-center gap-2 text-caption">
            <span className="min-w-0 flex-1 truncate font-mono">{who(p)}</span>
            <Button size="sm" variant="ghost" className="h-6 px-1.5 text-micro text-destructive" onClick={() => setRemoving(p.waId ?? p.userId ?? null)}>Remove</Button>
          </div>
        ))}
      </div>
      {!!g.joinRequests?.length && (
        <div className="space-y-1" data-testid="wabiz-group-requests">
          <p className="text-xs font-medium">Join requests</p>
          {g.joinRequests.map((j) => (
            <div key={j.id} className="flex items-center gap-2 text-caption">
              <span className="min-w-0 flex-1 truncate font-mono">{who(j)}</span>
              {([true, false] as const).map((approve) => (
                <Button key={String(approve)} size="sm" variant="ghost" className={cn("h-6 px-1.5 text-micro", !approve && "text-destructive")} disabled={busy === j.id}
                  onClick={() => void run(j.id, async () => { await answerJoinRequests(g.id, [j.id], approve); setG({ ...g, joinRequests: g.joinRequests!.filter((x) => x.id !== j.id) }); }, approve ? "Approved" : "Rejected")}>
                  {approve ? "Approve" : "Reject"}
                </Button>
              ))}
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog open={confirmReset} onOpenChange={setConfirmReset} title="Make a new invite link?" description="The current link stops working for everyone who has it." confirmLabel="New link"
        onConfirm={() => { setConfirmReset(false); void run("link", async () => { const l = await inviteLink(g.id, true); if (l) setG({ ...g, inviteLink: l }); }, "New invite link"); }} />
      <ConfirmDialog open={!!removing} onOpenChange={(o) => { if (!o) setRemoving(null); }} title="Remove from the group?" description="They cannot join again by the invite link." confirmLabel="Remove" destructive
        onConfirm={() => { const u = removing!; setRemoving(null); void run(u, async () => { await removeParticipants(g.id, [u]); setG({ ...g, participants: (g.participants ?? []).filter((p) => (p.waId ?? p.userId) !== u) }); }, "Removed"); }} />
    </div>
  );
}

export function WaGroupsPanel({ channel }: { channel: string }) {
  const { groups, isLoading, error, create, remove } = useWaGroups(channel);
  const [subject, setSubject] = useState("");
  const [approval, setApproval] = useState(false);
  const [open, setOpen] = useState<WaBusinessGroup | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const { busy, run } = useRun();
  if (open) return <WaGroupDetail channel={channel} group={open} onClose={() => setOpen(null)} />;
  return (
    <div className="space-y-2" data-testid="wabiz-groups">
      <p className="text-caption text-muted-foreground">WhatsApp groups the number creates (Official Business Accounts only): each is a conversation, answered by the agent like the others.</p>
      <div className="flex items-center gap-1.5">
        <Input className="h-8 text-xs" maxLength={128} placeholder="Clienti VIP" value={subject} onChange={(e) => setSubject(e.target.value)} data-testid="wabiz-group-new" />
        <label className="flex shrink-0 items-center gap-1 text-micro text-muted-foreground">Approval<Switch checked={approval} onCheckedChange={setApproval} /></label>
        <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1 text-xs" disabled={!subject.trim() || busy === "create"} data-testid="wabiz-group-create"
          onClick={() => void run("create", async () => { await create({ subject: subject.trim(), joinApprovalMode: approval ? "approval_required" : "auto_approve" }); setSubject(""); }, "Group requested: Meta confirms it in a moment")}>
          {busy === "create" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />} Create
        </Button>
      </div>
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {isLoading && !groups.length && <p className="text-caption text-muted-foreground">Loading…</p>}
      {!isLoading && !error && !groups.length && <p className="text-caption text-muted-foreground">No groups yet.</p>}
      {groups.map((g) => (
        <div key={g.id} className="flex items-center gap-2 rounded-md border border-border/40 px-2.5 py-1.5 text-caption" data-testid={`wabiz-group-${g.id}`}>
          <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => setOpen(g)}>{g.subject ?? g.id}</button>
          {g.suspended && <Badge variant="outline" className={cn("font-normal", TONE.destructive)}>suspended</Badge>}
          {g.participantCount !== undefined && <span className="text-micro text-muted-foreground">{g.participantCount} people</span>}
          <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive" onClick={() => setDeleting(g.id)}><Trash2 className="h-3.5 w-3.5" /></Button>
        </div>
      ))}
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => { if (!o) setDeleting(null); }} title="Delete this group?" description="Everyone is removed from it, the business too. This cannot be undone." confirmLabel="Delete" destructive
        onConfirm={() => { const id = deleting!; setDeleting(null); void run(id, () => remove(id), "Group deleted"); }} />
    </div>
  );
}

// ── Flows ────────────────────────────────────────────────────────────

function FlowErrors({ errors }: { errors: WaFlowValidationError[] }) {
  if (!errors.length) return null;
  return (
    <ul className="space-y-0.5 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-micro text-destructive" data-testid="wabiz-flow-errors">
      {errors.map((e, i) => <li key={i}><span className="font-mono">{e.error}</span>: {e.message}{e.line ? ` (line ${e.line})` : ""}</li>)}
    </ul>
  );
}

function WaFlowEditor({ channel, flow, onClose }: { channel: string; flow: WaBusinessFlow; onClose: () => void }) {
  const { get, setJson, update, publish, deprecate, refreshPreview } = useWaFlows(channel);
  const [json, setJsonText] = useState<string | null>(null);
  const [detail, setDetail] = useState<WaBusinessFlow | null>(null);
  const [errors, setErrors] = useState<WaFlowValidationError[]>(flow.validationErrors);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const { busy, run } = useRun();
  useEffect(() => {
    void get(flow.id).then((f) => { setDetail(f); setJsonText(f.flowJson ? prettyJson(f.flowJson) : prettyJson(WA_FLOW_STARTER)); setErrors(f.validationErrors); }, (e: Error) => toast.error(e.message));
  }, [get, flow.id]);
  const f = detail ?? flow;
  const draft = f.status === "DRAFT";
  const problem = json ? flowJsonProblem(json) : undefined;
  return (
    <div className="space-y-2 rounded-md border border-border/40 p-2.5" data-testid="wabiz-flow-editor">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-xs font-medium">{f.name}</p>
        <Badge variant="outline" className={cn("font-normal", TONE[flowStatusTone(f.status)])}>{f.status.toLowerCase()}</Badge>
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onClose}>Close</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-micro text-muted-foreground">
        <span>{f.categories.join(", ").toLowerCase().replace(/_/g, " ")}</span>
        {f.jsonVersion && <span>Flow JSON {f.jsonVersion}</span>}
        <label className="ml-auto flex items-center gap-1.5">Data endpoint
          <Switch checked={!!f.endpointUri} disabled={busy === "endpoint"} data-testid="wabiz-flow-endpoint"
            onCheckedChange={(on) => void run("endpoint", async () => setDetail(await update(f.id, { endpoint: on })), on ? "Data endpoint on" : "Data endpoint off")} />
        </label>
      </div>
      {f.preview?.url && (
        <div className="flex items-center gap-1.5 text-micro">
          <a href={f.preview.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-info hover:underline">Preview<ExternalLink className="h-3 w-3" /></a>
          <Button size="sm" variant="ghost" className="h-6 px-1.5 text-micro" onClick={() => void run("preview", async () => { const p = await refreshPreview(f.id); if (p) setDetail({ ...f, preview: p }); }, "New preview link")}><RefreshCw className="h-3 w-3" /></Button>
        </div>
      )}
      {json === null ? <p className="text-caption text-muted-foreground">Loading the Flow JSON…</p> : (
        <Textarea className="min-h-64 font-mono text-micro" value={json} onChange={(e) => setJsonText(e.target.value)} readOnly={!draft} spellCheck={false} data-testid="wabiz-flow-json" />
      )}
      {problem && <p className="text-caption text-warning">{problem}</p>}
      <FlowErrors errors={errors} />
      <div className="flex flex-wrap items-center justify-end gap-1">
        {draft && <Button size="sm" variant="outline" className="h-7 text-xs" disabled={!json || !!problem || busy === "save"} data-testid="wabiz-flow-save"
          onClick={() => void run("save", async () => { const e = await setJson(f.id, json!); setErrors(e); if (e.length) throw new Error(`Meta found ${e.length} error${e.length === 1 ? "" : "s"}`); }, "Saved: Meta found no errors")}>Save</Button>}
        {draft && <Button size="sm" className="h-7 text-xs" disabled={errors.length > 0 || busy === "publish"} data-testid="wabiz-flow-publish" onClick={() => setConfirmPublish(true)}>Publish</Button>}
        {f.status === "PUBLISHED" && <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive" disabled={busy === "deprecate"}
          onClick={() => void run("deprecate", async () => { await deprecate(f.id); setDetail({ ...f, status: "DEPRECATED" }); }, "Flow deprecated")}>Deprecate</Button>}
      </div>
      <ConfirmDialog open={confirmPublish} onOpenChange={setConfirmPublish} title="Publish this flow?"
        description="It can then be sent to people. Meta may not allow changing a published flow: changes go in a copy." confirmLabel="Publish"
        onConfirm={() => { setConfirmPublish(false); void run("publish", async () => { await publish(f.id); setDetail({ ...f, status: "PUBLISHED" }); }, "Flow published"); }} />
    </div>
  );
}

const prettyJson = (v: string | object) => { try { return JSON.stringify(typeof v === "string" ? JSON.parse(v) : v, null, 2); } catch { return String(v); } };

export function WaFlowsPanel({ channel }: { channel: string }) {
  const { flows, encryption, isLoading, error, create, remove, setupEncryption } = useWaFlows(channel);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<WaFlowCategory>("LEAD_GENERATION");
  const [open, setOpen] = useState<WaBusinessFlow | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirmKeys, setConfirmKeys] = useState(false);
  const [createErrors, setCreateErrors] = useState<WaFlowValidationError[]>([]);
  const { busy, run } = useRun();
  if (open) return <WaFlowEditor channel={channel} flow={open} onClose={() => setOpen(null)} />;
  return (
    <div className="space-y-2" data-testid="wabiz-flows">
      <p className="text-caption text-muted-foreground">Forms people fill in inside WhatsApp (bookings, sign-ups, surveys). Send a published flow from the chat or an agent; the answers arrive in the conversation.</p>
      <div className="flex items-center gap-1.5">
        <Input className="h-8 text-xs" maxLength={200} placeholder="Prenotazione tavolo" value={name} onChange={(e) => setName(e.target.value)} data-testid="wabiz-flow-name" />
        <Select value={category} onValueChange={(v) => setCategory(v as WaFlowCategory)}>
          <SelectTrigger className="h-8 w-44 shrink-0 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>{WA_FLOW_CATEGORIES.map((c) => <SelectItem key={c} value={c} className="text-xs">{c.toLowerCase().replace(/_/g, " ")}</SelectItem>)}</SelectContent>
        </Select>
        <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1 text-xs" disabled={!name.trim() || busy === "create"} data-testid="wabiz-flow-create"
          onClick={() => void run("create", async () => {
            const r = await create({ name: name.trim(), categories: [category], flowJson: JSON.stringify(WA_FLOW_STARTER) });
            setCreateErrors(r.validationErrors);
            setName("");
          }, "Flow created (a draft)")}>
          {busy === "create" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />} New
        </Button>
      </div>
      <FlowErrors errors={createErrors} />
      {error && <p className="text-caption text-destructive">{error.message}</p>}
      {isLoading && !flows.length && <p className="text-caption text-muted-foreground">Loading…</p>}
      {!isLoading && !error && !flows.length && <p className="text-caption text-muted-foreground">No flows yet.</p>}
      {flows.map((f) => (
        <div key={f.id} className="flex items-center gap-2 rounded-md border border-border/40 px-2.5 py-1.5 text-caption" data-testid={`wabiz-flow-${f.id}`}>
          <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => setOpen(f)}>{f.name}</button>
          {f.validationErrors.length > 0 && <span className="text-micro text-destructive">{f.validationErrors.length} errors</span>}
          <Badge variant="outline" className={cn("font-normal", TONE[flowStatusTone(f.status)])}>{f.status.toLowerCase()}</Badge>
          {f.status === "DRAFT" && <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive" onClick={() => setDeleting(f.id)}><Trash2 className="h-3.5 w-3.5" /></Button>}
        </div>
      ))}
      <div className="flex items-center gap-2 rounded-md border border-border/40 px-2.5 py-1.5 text-micro text-muted-foreground" data-testid="wabiz-flow-encryption">
        <KeyRound className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1">Data endpoint encryption: {encryption?.privateKeyStored && encryption.publicKeyAtMeta ? `set up${encryption.signatureStatus ? ` (${encryption.signatureStatus.toLowerCase()})` : ""}` : "not set up (needed only for flows with a data endpoint)"}</span>
        <Button size="sm" variant="ghost" className="h-6 px-1.5 text-micro" disabled={busy === "keys"} onClick={() => setConfirmKeys(true)} data-testid="wabiz-flow-setup-keys">
          {encryption?.privateKeyStored ? "New keys" : "Set up"}
        </Button>
      </div>
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => { if (!o) setDeleting(null); }} title="Delete this draft flow?" description="This cannot be undone." confirmLabel="Delete" destructive
        onConfirm={() => { const id = deleting!; setDeleting(null); void run(id, () => remove(id), "Flow deleted"); }} />
      <ConfirmDialog open={confirmKeys} onOpenChange={setConfirmKeys} title="Set up new encryption keys?"
        description="A new key pair: the private key stays in the vault, the public key replaces the number's previous one at Meta." confirmLabel="Set up"
        onConfirm={() => { setConfirmKeys(false); void run("keys", () => setupEncryption(), "Encryption set up"); }} />
    </div>
  );
}

/** Every management panel of a number, as tabs (in the channel's sheet). */
export function WaBusinessManage({ channel }: { channel: string }) {
  const { status } = useWaBusinessStatus(channel);
  return (
    <Tabs defaultValue="templates" className="w-full" data-testid="wabiz-manage">
      <TabsList className="flex h-auto w-full flex-wrap justify-start">
        <TabsTrigger value="templates" className="text-xs">Templates</TabsTrigger>
        <TabsTrigger value="profile" className="text-xs">Profile</TabsTrigger>
        <TabsTrigger value="automation" className="text-xs">Chat start</TabsTrigger>
        <TabsTrigger value="qr" className="text-xs">QR codes</TabsTrigger>
        <TabsTrigger value="flows" className="text-xs">Flows</TabsTrigger>
        <TabsTrigger value="groups" className="text-xs">Groups</TabsTrigger>
        <TabsTrigger value="calls" className="text-xs">Calls</TabsTrigger>
        <TabsTrigger value="phone" className="text-xs">Phone number</TabsTrigger>
        <TabsTrigger value="analytics" className="text-xs">Analytics</TabsTrigger>
        <TabsTrigger value="account" className="text-xs">Account updates</TabsTrigger>
        <TabsTrigger value="blocked" className="text-xs">Blocked</TabsTrigger>
      </TabsList>
      <TabsContent value="templates"><WaTemplatesManager channel={channel} /></TabsContent>
      <TabsContent value="profile"><WaProfileEditor channel={channel} canUploadPhoto={!!status?.capabilities?.profilePhoto} /></TabsContent>
      <TabsContent value="automation"><WaAutomationEditor channel={channel} /></TabsContent>
      <TabsContent value="qr"><WaQrCodesPanel channel={channel} /></TabsContent>
      <TabsContent value="flows"><WaFlowsPanel channel={channel} /></TabsContent>
      <TabsContent value="groups"><WaGroupsPanel channel={channel} /></TabsContent>
      <TabsContent value="calls"><WaCallingPanel channel={channel} /></TabsContent>
      <TabsContent value="phone" className="space-y-3"><WaUsernamePanel channel={channel} /><WaCoexistencePanel channel={channel} /><WaCommercePanel channel={channel} directSend={!!status?.capabilities?.directSend} />{status ? <WaPhonePanel channel={channel} status={status} /> : <p className="text-caption text-muted-foreground">Loading…</p>}</TabsContent>
      <TabsContent value="analytics"><WaAnalyticsPanel channel={channel} /></TabsContent>
      <TabsContent value="account"><WaAccountEventsList channel={channel} /></TabsContent>
      <TabsContent value="blocked"><WaBlockedList channel={channel} /></TabsContent>
    </Tabs>
  );
}
