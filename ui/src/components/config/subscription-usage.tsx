/**
 * Settings → Engines → Usage: how much of each subscription plan is used (Claude Code CLI accounts,
 * the ChatGPT plans Codex runs on), per account — the limits are the account's, so profiles and
 * agents show the usage of the account they run on.
 *
 * - One card per account: its windows (5 hours, week, week per model) as bars with when each resets,
 *   "read X ago" (or "reported by a run"), the plan, free resets, the sign-in's expiry, the last
 *   read's error, the agents and profiles on it, and Read again (the official program: no tokens; a
 *   stopped computer is not woken up).
 * - Its rules: threshold → window → action (notify, continue, pause new tasks, switch profile, pause
 *   running tasks, use a reset credit) with "resume at the reset" for the pause actions. Nothing is
 *   automatic by default: without rules an account only notifies at 85% and 100%.
 * - Codex plans: their free reset credits (how many, when each expires, the last attempt), "Use a
 *   reset credit" behind a confirmation (it cannot be undone), and how many days before an unused
 *   one expires it is announced.
 *
 * UsagePercentChip and AccountUsageLine are used by profile rows and the agent page.
 */
import { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { AlertTriangle, Gauge, Loader2, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useSubscriptionUsage } from "@polpo-ai/react";
import type { ProfileView, ResetCreditUseResult, UsageAccount, UsageRule, UsageRuleAction, UsageWindow } from "@polpo-ai/react";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { RESET_OUTCOME_TEXT, USAGE_ACTION_LABELS, usageTone } from "@/lib/subscription-usage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/connectors/connector-bits";
import { cn } from "@/lib/utils";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

const resetText = (iso?: string) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

export function UsageWindowBar({ w, compact }: { w: UsageWindow; compact?: boolean }) {
  const tone = usageTone(w.usedPercent);
  return (
    <div className="space-y-1 text-xs" data-testid={`usage-window-${w.id}`}>
      <div className="flex flex-wrap justify-between gap-x-2">
        <span className="text-muted-foreground">{w.label}</span>
        <span className={cn("tabular-nums", tone === "danger" ? "text-destructive" : tone === "warning" ? "text-warning" : "")}>
          {Math.round(w.usedPercent)}%{!compact && w.resetsAt ? ` · resets ${resetText(w.resetsAt)}` : ""}
        </span>
      </div>
      <Progress value={Math.min(100, Math.max(0, w.usedPercent))} aria-label={`${w.label} used`}
        className={cn(tone === "danger" ? "[&>[data-slot=progress-indicator]]:bg-destructive" : tone === "warning" ? "[&>[data-slot=progress-indicator]]:bg-warning" : "")} />
    </div>
  );
}

/** The account's highest window as a small chip (coloured only near the limit). */
export function UsagePercentChip({ account, className }: { account?: UsageAccount; className?: string }) {
  const h = account?.highest;
  if (!account || !h) return null;
  const tone = usageTone(h.usedPercent);
  return (
    <Badge variant="outline" data-testid={`usage-chip-${account.account}`} title={`${account.label}: ${h.label} ${Math.round(h.usedPercent)}%${h.resetsAt ? `, resets ${resetText(h.resetsAt)}` : ""}`}
      className={cn("h-5 gap-1 px-1.5 text-caption font-normal tabular-nums", tone === "danger" && "border-destructive/40 text-destructive", tone === "warning" && "border-warning/40 text-warning", className)}>
      <Gauge className="h-3 w-3" />{Math.round(h.usedPercent)}%
    </Badge>
  );
}

/** One line for an agent or a profile: "Account claude-max-01 · Week 62% · resets Fri 16:00". */
export function AccountUsageLine({ account }: { account?: UsageAccount }) {
  if (!account) return null;
  const h = account.highest;
  const tone = usageTone(h?.usedPercent);
  return (
    <p className="text-xs text-muted-foreground" data-testid="account-usage-line">
      Account <span className="font-medium text-foreground">{account.label}</span>
      {h ? <> · {h.label} <span className={cn("tabular-nums", tone === "danger" ? "text-destructive" : tone === "warning" ? "text-warning" : "text-foreground")}>{Math.round(h.usedPercent)}%</span>{h.resetsAt ? ` · resets ${resetText(h.resetsAt)}` : ""}</> : " · usage not read yet"}
    </p>
  );
}

const daysLeft = (iso?: string) => {
  if (!iso) return undefined;
  const ms = Date.parse(iso) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86_400_000)) : undefined;
};

/** A Codex plan's free reset credits: how many, when each expires, the last attempt, and spending one (confirmed). */
function ResetCreditsSection({ a, onUse, onNoticeDays }: { a: UsageAccount; onUse: (creditId?: string) => Promise<ResetCreditUseResult>; onNoticeDays: (days: number | null) => Promise<void> }) {
  const c = a.resetCredits!;
  const [confirm, setConfirm] = useState<{ creditId?: string; expiresAt?: string } | null>(null);
  const [spending, setSpending] = useState(false);
  const [days, setDays] = useState(String(c.expiryNoticeDays));
  const available = c.credits.filter((x) => x.status === "available");
  const use = async () => {
    setSpending(true);
    try {
      const r = await onUse(confirm?.creditId);
      if (r.outcome === "reset" || r.outcome === "alreadyRedeemed") toast.success(RESET_OUTCOME_TEXT[r.outcome]);
      else toast.warning(RESET_OUTCOME_TEXT[r.outcome] ?? r.outcome);
      setConfirm(null);
    } catch (err) { toast.error((err as Error).message); } finally { setSpending(false); }
  };
  const saveDays = async () => {
    const n = days.trim() === "" ? null : Number(days);
    if (n !== null && (!Number.isInteger(n) || n < 0 || n > 30)) { toast.error("Whole days from 0 (never) to 30"); return; }
    try { await onNoticeDays(n); toast.success("Saved"); } catch (err) { toast.error((err as Error).message); }
  };
  return (
    <div className="space-y-2 rounded-md border p-2" data-testid={`usage-credits-${a.account}`}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium" data-testid="usage-credits-count">{c.available ? `${c.available} free reset credit${c.available === 1 ? "" : "s"}` : "No free reset credits"}</span>
        <span className="text-muted-foreground">checked with each read</span>
        <Button size="sm" variant="outline" className="ml-auto h-7 text-xs" disabled={spending} onClick={() => setConfirm({ ...(available[0]?.id ? { creditId: available[0].id } : {}), ...(available[0]?.expiresAt ? { expiresAt: available[0].expiresAt } : {}) })}
          data-testid={`usage-credit-use-${a.account}`}>
          <RotateCcw className="h-3.5 w-3.5" /> Use a reset credit
        </Button>
      </div>
      {available.length > 0 && (
        <ul className="space-y-0.5 text-xs" data-testid="usage-credits-list">
          {available.map((x) => {
            const d = daysLeft(x.expiresAt);
            return (
              <li key={x.id} className="flex flex-wrap gap-x-2">
                <span>{x.title ?? "Reset credit"}</span>
                <span className={cn("text-muted-foreground", d !== undefined && d <= c.expiryNoticeDays && "text-warning")}>
                  {x.expiresAt ? `expires ${resetText(x.expiresAt)}${d !== undefined ? ` (${d === 0 ? "today" : d === 1 ? "in 1 day" : `in ${d} days`})` : ""}` : "no expiry"}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {c.pending && <p className="text-xs text-warning">An attempt since {resetText(c.pending.startedAt)} has no answer yet: using a credit again retries it (never spends two).</p>}
      {c.lastAttempt && (
        <p className="text-xs text-muted-foreground" data-testid="usage-credit-last">
          Last: {RESET_OUTCOME_TEXT[c.lastAttempt.outcome] ?? c.lastAttempt.outcome} · {formatDistanceToNow(new Date(c.lastAttempt.at), { addSuffix: true })} · by {c.lastAttempt.by === "rule" ? "a rule" : c.lastAttempt.by}
          {c.lastAttempt.error ? ` · ${c.lastAttempt.error}` : ""}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Announce an unused credit</span>
        <Input type="number" min={0} max={30} value={days} onChange={(e) => setDays(e.target.value)} className="h-7 w-14 text-xs" aria-label="Days before expiry" />
        <span className="text-muted-foreground">days before it expires (0: never)</span>
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => void saveDays()} data-testid="usage-credit-days-save">Save</Button>
      </div>
      <ConfirmDialog open={!!confirm} onOpenChange={(o) => { if (!o) setConfirm(null); }} destructive loading={spending}
        title="Use a reset credit?"
        description={<>This resets the limit windows of <strong>{a.label}</strong> now and the credit is gone: it cannot be undone.
          {confirm?.expiresAt ? ` It spends the credit that expires first (${resetText(confirm.expiresAt)}).` : ""}
          {" "}If no window needs a reset, Codex spends nothing.</>}
        confirmLabel="Use it" onConfirm={() => void use()} />
    </div>
  );
}

function RulesEditor({ a, profiles, onSave }: { a: UsageAccount; profiles: ProfileView[]; onSave: (rules: UsageRule[] | null) => Promise<void> }) {
  const [rules, setRules] = useState<UsageRule[]>(a.defaultRules ? [] : a.rules.map((r) => ({ ...r })));
  const [saving, setSaving] = useState(false);
  const windows = ["any", ...new Set((a.usage?.windows ?? []).map((w) => w.id).concat(["five_hour", "week"]))];
  const set = (i: number, patch: Partial<UsageRule>) => setRules((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async (next: UsageRule[] | null) => {
    setSaving(true);
    try { await onSave(next); toast.success(next?.length ? "Rules saved" : "Back to the default rules"); } catch (err) { toast.error((err as Error).message); } finally { setSaving(false); }
  };
  return (
    <div className="space-y-2" data-testid={`usage-rules-${a.account}`}>
      {rules.length === 0 && <p className="text-xs text-muted-foreground">Default rules: notify at 85% and 100%. Nothing is paused unless a rule says so.</p>}
      {rules.map((r, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 text-xs" data-testid="usage-rule">
          <span className="text-muted-foreground">At</span>
          <Input type="number" min={1} max={100} value={r.threshold} onChange={(e) => set(i, { threshold: Number(e.target.value) })} className="h-8 w-16 text-xs" aria-label="Threshold %" />
          <span className="text-muted-foreground">% of</span>
          <select className={selectClass} value={r.window} onChange={(e) => set(i, { window: e.target.value })} aria-label="Window">
            {windows.map((w) => <option key={w} value={w}>{w === "any" ? "any window" : w === "five_hour" ? "5 hours" : w === "week" ? "week" : w}</option>)}
          </select>
          <span className="text-muted-foreground">→</span>
          <select className={selectClass} value={r.action} aria-label="Action"
            onChange={(e) => { const action = e.target.value as UsageRuleAction; set(i, { action, ...(action === "switch-profile" ? { profileId: r.profileId ?? profiles[0]?.id } : { profileId: undefined }), ...(action === "pause-new" || action === "pause-running" ? {} : { autoResume: undefined }) }); }}>
            {(Object.keys(USAGE_ACTION_LABELS) as UsageRuleAction[]).filter((k) => k !== "use-reset-credit" || a.cli === "codex" || r.action === k).map((k) => <option key={k} value={k}>{USAGE_ACTION_LABELS[k]}</option>)}
          </select>
          {r.action === "switch-profile" && (
            <select className={selectClass} value={r.profileId ?? ""} onChange={(e) => set(i, { profileId: e.target.value })} aria-label="Profile">
              {profiles.map((p) => <option key={p.id} value={p.id}>{p.label ?? p.id}</option>)}
            </select>
          )}
          {(r.action === "pause-new" || r.action === "pause-running") && (
            <label className="flex items-center gap-1.5">
              <Switch checked={!!r.autoResume} onChange={(v) => set(i, { autoResume: v || undefined })} label="Resume at the reset" />
              <span className="text-muted-foreground">resume at the reset</span>
            </label>
          )}
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setRules((rs) => rs.filter((_, j) => j !== i))} aria-label="Remove rule"><Trash2 className="h-3.5 w-3.5" /></Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => setRules((rs) => [...rs, { threshold: 95, window: "any", action: "pause-new" }])} data-testid="usage-rule-add"><Plus className="h-3.5 w-3.5" /> Add rule</Button>
        <Button size="sm" className="h-8 text-xs" disabled={saving} onClick={() => void save(rules.length ? rules : null)} data-testid="usage-rules-save">Save rules</Button>
        {!a.defaultRules && <Button size="sm" variant="ghost" className="h-8 text-xs" disabled={saving} onClick={() => { setRules([]); void save(null); }}>Use defaults</Button>}
      </div>
    </div>
  );
}

function AccountCard({ a, profiles, onRefresh, onSaveRules, onUseCredit, onNoticeDays }: {
  a: UsageAccount; profiles: ProfileView[]; onRefresh: () => Promise<void>; onSaveRules: (rules: UsageRule[] | null) => Promise<void>;
  onUseCredit: (creditId?: string) => Promise<ResetCreditUseResult>; onNoticeDays: (days: number | null) => Promise<void>;
}) {
  const [reading, setReading] = useState(false);
  const [editing, setEditing] = useState(false);
  const u = a.usage;
  const refresh = async () => {
    setReading(true);
    try { await onRefresh(); } catch (err) { toast.error((err as Error).message); } finally { setReading(false); }
  };
  return (
    <div className="space-y-3 rounded-lg border p-3" data-testid={`usage-account-${a.account}`}>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">{a.label} <span className="font-mono text-xs text-muted-foreground">{a.account}</span></p>
          <p className="text-xs text-muted-foreground">
            {a.cli === "claude" ? "Claude Code" : "Codex"}{u?.plan ? ` · ${u.plan}` : ""}{a.computer ? ` · ${a.computer}` : ""}
            {u ? ` · ${u.source === "run" ? "reported by a run" : "read"} ${formatDistanceToNow(new Date(u.readAt), { addSuffix: true })}` : " · not read yet"}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {u?.status === "limited" && <Badge variant="outline" className="border-destructive/40 text-destructive">Limited</Badge>}
          <UsagePercentChip account={a} />
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={reading} onClick={() => void refresh()} data-testid={`usage-refresh-${a.account}`}>
            {reading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Read again
          </Button>
        </div>
      </div>
      {u?.windows.length ? <div className="grid gap-2 sm:grid-cols-2">{u.windows.map((w) => <UsageWindowBar key={w.id} w={w} />)}</div> : null}
      {u?.error && <p className="flex items-start gap-1 text-xs text-warning" data-testid="usage-error"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{u.error}</p>}
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {!a.resetCredits && u?.resetCredits ? <span>{u.resetCredits} free reset{u.resetCredits === 1 ? "" : "s"}</span> : null}
        {u?.loginExpiresAt ? <span>Sign-in expires {resetText(u.loginExpiresAt)}</span> : null}
        {a.agents.length ? <span>Agents: {a.agents.join(", ")}</span> : <span>No agent on it</span>}
        {a.profiles.length ? <span>Profiles: {a.profiles.join(", ")}</span> : null}
      </div>
      {a.resetCredits && <ResetCreditsSection a={a} onUse={onUseCredit} onNoticeDays={onNoticeDays} />}
      <div className="space-y-1">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-medium">Rules</span>
          <span className="text-muted-foreground">{a.defaultRules ? "default: notify at 85% and 100%" : a.rules.map((r) => `${r.threshold}% ${r.window === "any" ? "any" : r.window} → ${USAGE_ACTION_LABELS[r.action].toLowerCase()}${r.profileId ? ` ${r.profileId}` : ""}${r.autoResume ? " (resume at reset)" : ""}`).join("; ")}</span>
          <Button size="sm" variant="ghost" className="ml-auto h-7 text-xs" onClick={() => setEditing((v) => !v)} data-testid={`usage-rules-edit-${a.account}`}>{editing ? "Close" : "Edit rules"}</Button>
        </div>
        {editing && <RulesEditor a={a} profiles={profiles} onSave={async (r) => { await onSaveRules(r); setEditing(false); }} />}
      </div>
    </div>
  );
}

/** The Usage tab of Settings → Engines. */
export function SubscriptionUsagePanel({ profiles }: { profiles: ProfileView[] }) {
  const { accounts, isLoading, error, refresh, setRules, spendResetCredit } = useSubscriptionUsage();
  if (isLoading) return <p className="text-caption text-muted-foreground">Loading…</p>;
  if (error) return <p className="text-caption text-destructive">{error.message}</p>;
  return (
    <div className="space-y-3" data-testid="subscription-usage">
      <p className="text-caption text-muted-foreground">
        How much of each plan is used (Claude Code accounts, ChatGPT plans), read with the official programs — no tokens spent — and reported by runs.
        Accounts with tasks running are read again every 15 minutes; idle ones only when you ask.
      </p>
      {accounts.length === 0
        ? <p className="text-caption text-muted-foreground">No subscription accounts: add a CLI account (Settings → Harnesses) or a ChatGPT plan gateway.</p>
        : accounts.map((a) => (
          <AccountCard key={a.account} a={a} profiles={profiles}
            onRefresh={async () => { await refresh(a.account); }}
            onSaveRules={async (r) => { await setRules(a.account, r); }}
            onUseCredit={(creditId) => spendResetCredit(a.account, creditId ? { creditId } : {})}
            onNoticeDays={async (days) => { await setRules(a.account, undefined, { creditExpiryNoticeDays: days }); }} />
        ))}
    </div>
  );
}
