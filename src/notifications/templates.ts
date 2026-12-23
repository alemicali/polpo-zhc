import { getHookEventDef } from "@polpo-ai/core";
import type { NotificationLanguage, NotificationSeverity } from "../core/types.js";

/**
 * Default notification texts: a title and a short body for each event, written for a person
 * glancing at a phone lock screen — who did what, on which thing, and how it went — in Italian or
 * English (settings.notifications.language). A rule's own `template` replaces them (applyTemplate).
 *
 * Titles name tasks, missions and agents (never ids, exit codes or status names) and start with an
 * emoji for the outcome; long names are cut with "…". Bodies are one to three short lines.
 */

const SEVERITY_EMOJI: Record<NotificationSeverity, string> = {
  info: "ℹ️",
  warning: "⚠️",
  critical: "🚨",
};

/**
 * Names looked up for an event whose payload carries only ids (the router asks the orchestrator):
 * the task's title and agent, the mission's name.
 */
export interface NotificationNames {
  taskTitle?: string;
  agentName?: string;
  missionName?: string;
}

export interface TemplateContext {
  event: string;
  data: unknown;
  severity: NotificationSeverity;
  /** Default "en". */
  language?: NotificationLanguage;
  /** Names resolved from the ids in the payload, when the payload does not carry them. */
  names?: NotificationNames;
}

/** Longest task / mission name shown in a title before it is cut with "…". */
const NAME_MAX = 40;
/** Longest free text (a question, a reason, feedback) shown in a body. */
const TEXT_MAX = 200;

// ── Payload access ──

function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? v as Record<string, unknown> : undefined;
}

function str(data: unknown, key: string): string {
  const v = obj(data)?.[key];
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}

function num(data: unknown, key: string): number | undefined {
  const v = obj(data)?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function bool(data: unknown, key: string): boolean {
  return obj(data)?.[key] === true;
}

// ── Formatting ──

/** One line, at most `max` characters (cut with "…"). */
export function clip(text: string, max = NAME_MAX): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** A number with the language's decimal separator. */
function dec(n: number, digits: number, lang: NotificationLanguage): string {
  const s = n.toFixed(digits);
  return lang === "it" ? s.replace(".", ",") : s;
}

/** Money in dollars, e.g. $12.30 / $12,30. */
function usd(n: number | undefined, lang: NotificationLanguage): string {
  return `$${dec(n ?? 0, 2, lang)}`;
}

/** A duration a person reads at a glance: 45 s, 12 min, 2 h 5 min, 3 days. */
export function duration(ms: number | undefined, lang: NotificationLanguage): string {
  const s = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
  const d = Math.round(h / 24);
  return lang === "it" ? `${d} giorni` : `${d} days`;
}

/** A date and time, e.g. "15 dic, 18:30" / "15 Dec, 18:30"; the text itself when it is not a date. */
function when(iso: string, lang: NotificationLanguage): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(lang === "it" ? "it-IT" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Singular or plural by count: n(3, "task", "tasks") → "3 tasks". */
function n(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// ── The texts ──

interface Rendered {
  title: string;
  body: string[];
}

/** Quote a name the language's way: «X» / “X”. */
function quoted(name: string, lang: NotificationLanguage): string {
  return lang === "it" ? `«${clip(name)}»` : `“${clip(name)}”`;
}

function render(ctx: TemplateContext): Rendered {
  const lang: NotificationLanguage = ctx.language === "it" ? "it" : "en";
  const it = lang === "it";
  const t = (itText: string, enText: string) => (it ? itText : enText);
  const { event, data } = ctx;
  const names = ctx.names ?? {};
  const task = obj(obj(data)?.task);

  // what the event is about, by name; a generic word when the name is not known
  const taskTitle = str(task, "title") || str(data, "taskTitle") || names.taskTitle
    || (event === "task:recovered" || event === "costs:gateway-hold" ? str(data, "title") : "");
  const agent = str(data, "agentName") || str(task, "assignTo") || names.agentName || t("l'agente", "the agent");
  const missionName = (event.startsWith("mission:") ? str(data, "name") || str(data, "group") : "")
    || names.missionName || str(data, "group");
  const taskRef = taskTitle ? quoted(taskTitle, lang) : t("un'attività", "a task");
  const missionRef = missionName ? quoted(missionName, lang) : t("una missione", "a mission");
  const Mission = (rest: string) => missionName ? `${t("Missione", "Mission")} ${missionRef} ${rest}` : `${t("Missione", "Mission")} ${rest}`;
  const account = str(data, "label") || str(data, "account");
  const gateway = str(data, "label") || str(data, "gateway");
  const pct = (key: string) => `${dec(num(data, key) ?? 0, 0, lang)}%`;
  const score = (key: string) => (num(data, key) ?? 0) > 0 ? `${dec(num(data, key)!, 1, lang)}/5` : "";
  const text = (key: string) => clip(str(data, key), TEXT_MAX);

  switch (event) {
    // ── Tasks ──
    case "task:created": {
      const to = str(task, "assignTo");
      return { title: `🆕 ${t("Nuova attività", "New task")}: ${taskRef}`, body: to ? [t(`Assegnata a ${to}.`, `Assigned to ${to}.`)] : [] };
    }
    case "task:transition": {
      const to = str(data, "to");
      const from = str(data, "from");
      const reason = text("reason");
      if (bool(data, "skipped")) {
        return { title: `⏭️ ${taskRef} ${t("saltata", "skipped")}`, body: [t("Una decisione ha preso un'altra strada: questa attività non serve.", "A decision took another branch, so this task was not needed.")] };
      }
      switch (to) {
        case "assigned":
          return { title: `📋 ${taskRef} ${t("assegnata a", "assigned to")} ${agent}`, body: [] };
        case "in_progress":
          return from === "pending" || from === "assigned"
            ? { title: `▶️ ${agent} ${t("ha iniziato", "started")} ${taskRef}`, body: [] }
            : { title: `▶️ ${agent} ${t("ha ripreso", "resumed")} ${taskRef}`, body: [] };
        case "review":
          return { title: `🔍 ${taskRef} ${t("in revisione", "under review")}`, body: [t(`${agent} ha finito: ora si controlla il risultato.`, `${agent} is done; the result is being checked.`)] };
        case "done":
          return { title: `✅ ${taskRef} ${t("completata", "done")}`, body: str(task, "assignTo") || names.agentName ? [t(`Fatta da ${agent}.`, `Done by ${agent}.`)] : [] };
        case "failed":
          return { title: `❌ ${taskRef} ${t("non riuscita", "failed")}`, body: [reason || t("Aprila per vedere cosa è successo.", "Open it to see what happened.")] };
        case "cancelled":
          return { title: `⏹️ ${taskRef} ${t("annullata", "cancelled")}`, body: reason ? [reason] : [] };
        case "paused":
          return { title: `⏸️ ${taskRef} ${t("in pausa", "paused")}`, body: reason ? [reason] : [] };
        case "awaiting_approval":
          return { title: `🔔 ${taskRef} ${t("aspetta un'approvazione", "is waiting for approval")}`, body: [] };
        case "pending":
          return { title: `⏳ ${taskRef} ${t("in attesa", "waiting")}`, body: reason ? [reason] : [] };
        case "draft":
          return { title: `📝 ${taskRef} ${t("tornata in bozza", "back to draft")}`, body: [] };
        default:
          return { title: `${SEVERITY_EMOJI[ctx.severity]} ${taskRef}: ${to}`, body: [] };
      }
    }
    case "task:retry":
      return {
        title: `🔁 ${taskRef}: ${t("nuovo tentativo", "trying again")} (${num(data, "attempt") ?? 0} ${t("di", "of")} ${num(data, "maxRetries") ?? 0})`,
        body: [t(`Il risultato non andava bene: ${agent} ci riprova.`, `The result was not good enough, so ${agent} tries again.`)],
      };
    case "task:fix":
      return {
        title: `🔧 ${taskRef}: ${t("correzione", "fixing")} (${num(data, "attempt") ?? 0} ${t("di", "of")} ${num(data, "maxFix") ?? 0})`,
        body: [t("La revisione ha trovato qualcosa da sistemare.", "The review found something to fix.")],
      };
    case "task:maxRetries":
      return {
        title: `❌ ${taskRef}: ${t("tentativi esauriti", "out of retries")}`,
        body: [t("L'attività non è riuscita. Aprila per vedere cosa è successo e riprovarla.", "The task failed. Open it to see what happened and retry it.")],
      };
    case "task:timeout":
      return {
        title: `⏱️ ${taskRef}: ${t("tempo scaduto", "out of time")}`,
        body: [t(`${agent} ha lavorato ${duration(num(data, "elapsed"), lang)}, oltre il limite di ${duration(num(data, "timeout"), lang)}, ed è stato fermato.`,
          `${agent} worked ${duration(num(data, "elapsed"), lang)}, past the ${duration(num(data, "timeout"), lang)} limit, and was stopped.`)],
      };
    case "task:question":
      return { title: `❓ ${agent} ${t("ha una domanda su", "has a question about")} ${taskRef}`, body: [text("question")] };
    case "task:answered":
      return {
        title: `💬 ${t("Risposta data a", "Answered")} ${agent} ${t("su", "on")} ${taskRef}`,
        body: [`${t("Domanda", "Question")}: ${text("question")}`, `${t("Risposta", "Answer")}: ${text("answer")}`],
      };
    case "task:recovered":
      return {
        title: `🩹 ${taskRef} ${t("ripresa dopo un riavvio", "picked up after a restart")}`,
        body: [t("Il server si è riavviato: l'attività riparte da dove era.", "The server restarted; the task carries on where it was.")],
      };

    // ── Agents ──
    case "agent:spawned":
      return { title: `▶️ ${agent} ${t("ha iniziato", "started")} ${taskRef}`, body: [] };
    case "agent:finished": {
      const took = duration(num(data, "duration"), lang);
      return (num(data, "exitCode") ?? 0) === 0
        ? { title: `✅ ${agent} ${t("ha finito", "finished")} ${taskRef}`, body: [t(`Ci ha messo ${took}.`, `Took ${took}.`)] }
        : {
          title: `❌ ${agent} ${t("non è riuscito a finire", "could not finish")} ${taskRef}`,
          body: [t(`Si è fermato con un errore dopo ${took}. Apri l'attività per i dettagli.`, `It stopped with an error after ${took}. Open the task for details.`)],
        };
    }
    case "agent:stale": {
      const idle = duration(num(data, "idleMs"), lang);
      return str(data, "action") === "killed"
        ? { title: `🛑 ${agent} ${t("fermato: bloccato su", "stopped: stuck on")} ${taskRef}`, body: [t(`Non faceva progressi da ${idle}, quindi è stato interrotto.`, `It made no progress for ${idle}, so it was stopped.`)] }
        : { title: `😴 ${agent} ${t("è fermo da", "has been idle for")} ${idle} ${t("su", "on")} ${taskRef}`, body: [t("Nessun segno di attività: se non riparte verrà fermato.", "No sign of activity; it will be stopped if it does not move.")] };
    }

    // ── Review ──
    case "assessment:complete": {
      const s = score("globalScore");
      const msg = text("message");
      return bool(data, "passed")
        ? { title: `✅ ${taskRef} ${t("ha superato la revisione", "passed review")}`, body: s ? [`${t("Voto", "Score")}: ${s}.`] : [] }
        : { title: `⚠️ ${taskRef} ${t("non ha superato la revisione", "did not pass review")}`, body: [...(s ? [`${t("Voto", "Score")}: ${s}.`] : []), ...(msg ? [msg] : [])] };
    }

    // ── Missions ──
    case "mission:saved":
      return { title: `💾 ${t("Missione salvata", "Mission saved")}: ${missionRef}`, body: [] };
    case "mission:executed":
      return { title: `🚀 ${Mission(t("avviata", "started"))}`, body: [it ? `${n(num(data, "taskCount") ?? 0, "attività", "attività")} in coda.` : `${n(num(data, "taskCount") ?? 0, "task", "tasks")} queued.`] };
    case "mission:completed": {
      const report = obj(obj(data)?.report);
      const tasks = (Array.isArray(report?.tasks) ? report.tasks : []).map(obj).filter((x): x is Record<string, unknown> => !!x);
      const done = tasks.filter((x) => x.status === "done" && x.notReached !== true).length;
      const failed = tasks.filter((x) => x.status === "failed").length;
      const cancelled = tasks.filter((x) => x.status === "cancelled").length;
      const counts = it
        ? [`${done} ${done === 1 ? "attività completata" : "attività completate"}`, ...(failed ? [`${failed} ${failed === 1 ? "non riuscita" : "non riuscite"}`] : []), ...(cancelled ? [`${cancelled} ${cancelled === 1 ? "annullata" : "annullate"}`] : [])]
        : [`${n(done, "task", "tasks")} done`, ...(failed ? [`${failed} failed`] : []), ...(cancelled ? [`${cancelled} cancelled`] : [])];
      const body = tasks.length ? [`${counts.join(", ")}.`] : [];
      const avg = typeof report?.avgScore === "number" ? `${dec(report.avgScore, 1, lang)}/5` : "";
      if (avg) body.push(`${t("Voto medio", "Average score")}: ${avg}.`);
      if (bool(data, "allPassed")) return { title: `✅ ${Mission(t("completata", "completed"))}`, body };
      if (failed) return { title: `❌ ${Mission(t("non riuscita", "failed"))}`, body: [...body, t("Apri la missione per vedere cosa non è andato.", "Open the mission to see what went wrong.")] };
      if (cancelled) return { title: `⏹️ ${Mission(t("interrotta", "stopped"))}`, body };
      return { title: `⚠️ ${Mission(t("sotto la qualità richiesta", "below the required quality"))}`, body };
    }
    case "mission:resumed": {
      const retried = num(data, "retried") ?? 0;
      const pending = num(data, "pending") ?? 0;
      const parts = it
        ? [...(retried ? [`${retried} attività da rifare`] : []), ...(pending ? [`${pending} in attesa`] : [])]
        : [...(retried ? [`${n(retried, "task", "tasks")} to redo`] : []), ...(pending ? [`${pending} waiting`] : [])];
      return { title: `▶️ ${Mission(t("ripresa", "resumed"))}`, body: parts.length ? [`${parts.join(", ")}.`] : [] };
    }
    case "mission:deleted": {
      const deleted = num(data, "deletedTasks") ?? 0;
      return {
        title: `🗑️ ${missionName ? `${t("Missione eliminata", "Mission deleted")}: ${missionRef}` : t("Missione eliminata", "Mission deleted")}`,
        body: deleted ? [it ? `Insieme alle sue ${n(deleted, "attività", "attività")}.` : `Along with its ${n(deleted, "task", "tasks")}.`] : [],
      };
    }
    case "mission:budget-exceeded":
      return {
        title: `💸 ${missionRef} ${t("ha finito il budget", "is over budget")}`,
        body: [
          t(`Spesi ${usd(num(data, "spentUsd"), lang)} su ${usd(num(data, "budgetUsd"), lang)}.`, `Spent ${usd(num(data, "spentUsd"), lang)} of ${usd(num(data, "budgetUsd"), lang)}.`),
          t("Le attività in corso finiscono, nessuna nuova parte finché non alzi o togli il budget.", "Running tasks finish; no new one starts until you raise or remove the budget."),
        ],
      };
    case "mission:budget-resumed":
      return { title: `💰 ${t("Budget alzato", "Budget raised")}: ${missionRef} ${t("riparte", "goes on")}`, body: [] };

    // ── Costs and plan usage ──
    case "costs:gateway-budget": {
      const hold = str(data, "action") === "hold-new";
      return {
        title: `💸 ${t("Gateway", "Gateway")} ${clip(gateway)} ${t("al", "at")} ${pct("percent")} ${t("del budget", "of its budget")}`,
        body: [
          t(`Spesi ${usd(num(data, "spentUsd"), lang)} su ${usd(num(data, "monthlyUsd"), lang)} questo mese.`, `Spent ${usd(num(data, "spentUsd"), lang)} of ${usd(num(data, "monthlyUsd"), lang)} this month.`),
          hold
            ? t("Le nuove esecuzioni aspettano, quelle in corso finiscono. Alza il budget o scegli un altro profilo (Impostazioni → Engines).", "New runs wait; running ones finish. Raise the budget or pick another profile (Settings → Engines).")
            : t("Solo un avviso: tutto continua.", "Just a heads-up: everything goes on."),
        ],
      };
    }
    case "costs:gateway-hold":
      return {
        title: `⏳ ${taskRef} ${t("aspetta: budget del gateway finito", "waits: gateway over budget")}`,
        body: [t(`Il gateway ${gateway} è al ${pct("percent")} del budget mensile. L'attività parte quando il budget sale, a inizio mese o con un altro profilo.`,
          `Gateway ${gateway} is at ${pct("percent")} of its monthly budget. The task starts when the budget is raised, the month turns, or it gets another profile.`)],
      };
    case "usage:threshold": {
      const act = str(data, "action");
      const body = [act === "pause-new" ? t("Le nuove attività su questo account sono in pausa.", "New tasks on this account are paused.")
        : act === "pause-running" ? t("Le sue attività sono in pausa, anche quelle in corso.", "Its tasks are paused, running ones too.")
          : act === "switch-profile" ? t(`Le nuove attività usano il profilo ${str(data, "profileId")}.`, `New tasks run on profile ${str(data, "profileId")}.`)
            : t("Solo un avviso: le attività continuano.", "Just a heads-up: tasks go on.")];
      if (str(data, "resetsAt")) body.push(t(`Si azzera il ${when(str(data, "resetsAt"), lang)}.`, `Resets ${when(str(data, "resetsAt"), lang)}.`));
      return { title: `📊 ${clip(account)}: ${str(data, "windowLabel")} ${t("al", "at")} ${pct("usedPercent")}`, body };
    }
    case "usage:updated":
      return { title: `📊 ${clip(account)}: ${t("uso al", "usage at")} ${pct("usedPercent")}`, body: [] };
    case "usage:reset-credit": {
      const outcome = str(data, "outcome");
      const body = [outcome === "reset" ? t("Un credito di reset è stato usato: i limiti sono azzerati.", "A reset credit was used: the limits are reset.")
        : outcome === "noCredit" ? t("Non restano crediti di reset.", "No reset credit left.")
          : outcome === "nothingToReset" ? t("Non c'era niente da azzerare: nessun credito speso.", "Nothing to reset, no credit spent.")
            : outcome === "alreadyRedeemed" ? t("Questo reset era già stato fatto.", "This reset was already done.")
              : t("Codex non ha risposto: per quanto si sa, nessun credito speso.", "Codex could not be reached; no credit known to be spent.")];
      if (str(data, "remaining") !== "") body.push(t(`Crediti di reset rimasti: ${str(data, "remaining")}.`, `Reset credits left: ${str(data, "remaining")}.`));
      if (str(data, "error")) body.push(`${t("Errore", "Error")}: ${text("error")}`);
      return { title: `🔄 ${clip(account)}: ${outcome === "reset" ? t("limiti azzerati", "limits reset") : t("reset non fatto", "no reset")}`, body };
    }
    case "usage:reset-credit-expiring": {
      const days = num(data, "days") ?? 0;
      return {
        title: `⏳ ${clip(account)}: ${it ? `un credito di reset scade tra ${n(days, "giorno", "giorni")}` : `a reset credit expires in ${n(days, "day", "days")}`}`,
        body: [t(`Scade il ${when(str(data, "expiresAt"), lang)}. Crediti disponibili: ${str(data, "available")}.`, `It expires ${when(str(data, "expiresAt"), lang)}. Credits available: ${str(data, "available")}.`)],
      };
    }

    // ── Backups ──
    case "backup:alert": {
      const body = str(data, "message") ? [text("message")] : [];
      if (str(data, "lastOkAt")) body.push(t(`Ultimo backup riuscito: ${when(str(data, "lastOkAt"), lang)}.`, `Last good backup: ${when(str(data, "lastOkAt"), lang)}.`));
      body.push(t("Stato e storico: Impostazioni → Backup.", "Status and history: Settings → Backup."));
      return {
        title: str(data, "reason") === "stale"
          ? `🚨 ${t(`Backup ${str(data, "kind")} troppo vecchio`, `${str(data, "kind")} backup is out of date`)}`
          : `🚨 ${t(`Backup ${str(data, "kind")} non riuscito`, `${str(data, "kind")} backup failed`)}`,
        body,
      };
    }
    case "backup:run": {
      const ok = bool(data, "ok");
      const body = [t(`${ok ? "Fatto" : "Fermato"} in ${duration(num(data, "durationMs"), lang)}.`, `${ok ? "Done" : "Stopped"} in ${duration(num(data, "durationMs"), lang)}.`)];
      if (str(data, "error")) body.push(`${t("Errore", "Error")}: ${text("error")}`);
      return {
        title: ok ? `✅ ${t(`Backup ${str(data, "kind")} fatto`, `${str(data, "kind")} backup done`)}` : `❌ ${t(`Backup ${str(data, "kind")} non riuscito`, `${str(data, "kind")} backup failed`)}`,
        body,
      };
    }

    // ── Approvals ──
    case "approval:requested": {
      const gate = str(data, "gateName");
      const subject = taskTitle ? taskRef : missionName ? missionRef : gate ? quoted(gate, lang) : "";
      const body: string[] = [];
      if (gate && subject !== quoted(gate, lang)) body.push(t(`Il controllo ${quoted(gate, lang)} aspetta un tuo sì o no.`, `The ${quoted(gate, lang)} check is waiting for your yes or no.`));
      if (missionName && taskTitle) body.push(`${t("Missione", "Mission")}: ${missionRef}.`);
      const version = num(data, "version");
      if (version) body.push(t(`È la versione ${version}: prende il posto della precedente.`, `It is version ${version}: it takes the place of the earlier one.`));
      body.push(str(data, "kind") === "action" || str(data, "kind") === "intent"
        ? t("Aprila per approvare, chiedere modifiche o rifiutare.", "Open it to approve, ask for changes or reject.")
        : t("Aprila per approvare o rifiutare.", "Open it to approve or reject."));
      return { title: `🔔 ${t("Da approvare", "Needs your approval")}${subject ? `: ${subject}` : ""}`, body };
    }
    case "approval:resolved": {
      const approved = str(data, "status") === "approved";
      const by = str(data, "resolvedBy");
      const what = taskTitle ? ` ${taskRef}` : "";
      return {
        title: str(data, "answer") === "revise" ? `✏️ ${t("Modifiche chieste", "Changes asked")}${what}` : approved ? `👍 ${t("Approvata", "Approved")}${what}` : `👎 ${t("Rifiutata", "Rejected")}${what}`,
        body: by ? [t(`Da ${by}.`, `By ${by}.`)] : [],
      };
    }
    case "approval:rejected": {
      const count = num(data, "rejectionCount") ?? 0;
      const body = str(data, "feedback") ? [`${t("Motivo", "Feedback")}: ${text("feedback")}`] : [];
      if (count > 1) body.push(t(`È la ${count}ª volta.`, `Rejection #${count}.`));
      return { title: `↩️ ${taskRef} ${t("rifiutata: si rifà", "rejected: back to work")}`, body };
    }
    case "approval:timeout":
      return {
        title: `⌛ ${t("Approvazione scaduta", "Approval timed out")}${taskTitle ? `: ${taskRef}` : ""}`,
        body: [str(data, "action") === "approve"
          ? t("Nessuno ha risposto in tempo: approvata automaticamente.", "Nobody answered in time, so it was approved automatically.")
          : t("Nessuno ha risposto in tempo: rifiutata automaticamente.", "Nobody answered in time, so it was rejected automatically.")],
      };
    case "approval:withdrawn":
      return {
        title: `↪️ ${t("Approvazione ritirata", "Approval withdrawn")}${taskTitle ? `: ${taskRef}` : ""}`,
        body: [str(data, "replacedBy")
          ? t("Una versione più recente ha preso il suo posto.", "A newer version took its place.")
          : t("Non serve più rispondere.", "Nobody has to answer it any more.")],
      };
    case "approval:auto-blocked":
      return { title: `🚫 ${t("Bloccato da", "Blocked by")} ${quoted(str(data, "gateName"), lang)}`, body: taskTitle ? [`${t("Attività", "Task")}: ${taskRef}.`] : [] };

    // ── Escalation ──
    case "escalation:triggered": {
      const to = str(data, "target") || str(data, "handler");
      return {
        title: `📣 ${taskRef}: ${t("chiesto aiuto", "escalated")} (${t("livello", "level")} ${num(data, "level") ?? 0})`,
        body: to ? [t(`Passata a ${to}.`, `Handed to ${to}.`)] : [],
      };
    }
    case "escalation:resolved":
      return { title: `✅ ${taskRef}: ${t("problema risolto", "issue resolved")}`, body: [] };
    case "escalation:human":
      return { title: `🙋 ${t("Serve il tuo intervento su", "Needs you:")} ${taskRef}`, body: str(data, "message") ? [text("message")] : [] };

    // ── Blocked dependencies ──
    case "deadlock:detected": {
      const ids = obj(data)?.taskIds;
      const count = Array.isArray(ids) ? ids.length : 0;
      const fixable = num(data, "resolvableCount") ?? 0;
      return {
        title: `🧱 ${t("Attività bloccate a catena", "Tasks stuck on failed ones")}`,
        body: [it ? `${n(count, "attività aspetta", "attività aspettano")} attività non riuscite. Polpo prova a sbloccarne ${fixable}.`
          : `${n(count, "task waits", "tasks wait")} on failed ones. Polpo tries to unblock ${fixable}.`],
      };
    }
    case "deadlock:resolved":
      return {
        title: `🔓 ${taskRef} ${t("sbloccata", "unblocked")}`,
        body: [str(data, "action") === "retry"
          ? t("L'attività da cui dipendeva viene ritentata.", "The task it depended on is retried.")
          : t("Si va avanti senza l'attività non riuscita.", "It goes on without the failed one.")],
      };
    case "deadlock:unresolvable":
      return { title: `🧱 ${taskRef} ${t("resta bloccata", "stays blocked")}`, body: str(data, "reason") ? [text("reason")] : [] };

    // ── Deadlines ──
    case "sla:warning":
    case "sla:violated":
    case "sla:met": {
      const isMission = str(data, "entityType") === "mission";
      const ref = isMission ? missionRef : taskRef;
      if (event === "sla:warning") {
        const used = Math.round((num(data, "percentUsed") ?? 0) * 100);
        return {
          title: `⏰ ${ref} ${t("è vicina alla scadenza", "is close to its deadline")}`,
          body: [t(`Restano ${duration(num(data, "remaining"), lang)} (usato il ${used}% del tempo).`, `${duration(num(data, "remaining"), lang)} left (${used}% of the time used).`)],
        };
      }
      if (event === "sla:violated") {
        return { title: `🚨 ${ref} ${t("ha superato la scadenza", "missed its deadline")}`, body: [t(`In ritardo di ${duration(num(data, "overdueMs"), lang)}.`, `${duration(num(data, "overdueMs"), lang)} late.`)] };
      }
      return { title: `✅ ${ref} ${t("finita in tempo", "finished on time")}`, body: [t(`Con ${duration(num(data, "marginMs"), lang)} di margine.`, `${duration(num(data, "marginMs"), lang)} to spare.`)] };
    }

    // ── Quality ──
    case "quality:gate:passed":
    case "quality:gate:failed": {
      const passed = event === "quality:gate:passed";
      const s = score("avgScore");
      const body = missionName ? [`${t("Missione", "Mission")}: ${missionRef}.`] : [];
      if (!passed && str(data, "reason")) body.push(text("reason"));
      if (s) body.push(`${t("Voto medio", "Average score")}: ${s}.`);
      return {
        title: passed
          ? `✅ ${t("Controllo qualità superato", "Quality check passed")}: ${quoted(str(data, "gateName"), lang)}`
          : `❌ ${t("Controllo qualità non superato", "Quality check failed")}: ${quoted(str(data, "gateName"), lang)}`,
        body,
      };
    }
    case "quality:threshold:failed":
      return {
        title: `⚠️ ${missionRef}: ${t("qualità", "quality")} ${dec(num(data, "avgScore") ?? 0, 1, lang)}/5 (${t("minimo", "needs")} ${dec(num(data, "threshold") ?? 0, 1, lang)})`,
        body: [t("La missione non raggiunge la qualità richiesta e conta come non riuscita.", "The mission is below the required quality and counts as failed.")],
      };

    // ── Schedules ──
    case "schedule:triggered":
      return { title: `⏰ ${t("Partita la missione programmata", "Scheduled mission started")}: ${missionRef}`, body: [] };
    case "schedule:created":
      return {
        title: `🗓️ ${Mission(t("programmata", "scheduled"))}`,
        body: str(data, "nextRunAt") ? [t(`Prossima esecuzione: ${when(str(data, "nextRunAt"), lang)}.`, `Next run: ${when(str(data, "nextRunAt"), lang)}.`)] : [],
      };
    case "schedule:completed":
      return { title: `✅ ${t("Esecuzione programmata finita", "Scheduled run finished")}: ${missionRef}`, body: [] };

    default: {
      // an event without its own text: its catalog label, and its plain fields (not ids)
      const lines: string[] = [];
      const record = obj(data);
      if (record) {
        for (const [k, v] of Object.entries(record)) {
          if (/id$/i.test(k) || v === undefined || v === null || typeof v === "object") continue;
          lines.push(`${k}: ${clip(String(v), TEXT_MAX)}`);
        }
      }
      return { title: `${SEVERITY_EMOJI[ctx.severity]} ${getHookEventDef(event)?.label ?? event}`, body: lines };
    }
  }
}

/** The generic words used when a name is not known: capitalized when they open a title. */
const GENERIC_OPENERS = ["un'attività", "una missione", "l'agente", "a task", "a mission", "the agent"];

/** The default title of a notification. */
export function defaultTitle(ctx: TemplateContext): string {
  const title = render(ctx).title;
  const space = title.indexOf(" ");
  const rest = title.slice(space + 1);
  return GENERIC_OPENERS.some((w) => rest.startsWith(w))
    ? `${title.slice(0, space + 1)}${rest[0].toUpperCase()}${rest.slice(1)}`
    : title;
}

/** The default body of a notification (one to three short lines). */
export function defaultBody(ctx: TemplateContext): string {
  return render(ctx).body.filter(Boolean).join("\n");
}

/**
 * Apply a user-defined template string.
 * Simple {{variable}} replacement from the data payload.
 */
export function applyTemplate(template: string, data: unknown): string {
  if (typeof data !== "object" || data === null) return template;
  const record = data as Record<string, unknown>;

  return template.replace(/\{\{(\w+(?:\.\w+)*)\}\}/g, (_match, path: string) => {
    const parts = path.split(".");
    let current: unknown = record;
    for (const part of parts) {
      if (typeof current !== "object" || current === null) return "";
      current = (current as Record<string, unknown>)[part];
    }
    return current !== undefined && current !== null ? String(current) : "";
  });
}
