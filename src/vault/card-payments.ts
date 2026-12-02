/**
 * Card payments from browser_autofill: the approval step and the spending log.
 *
 * Filling a card is a payment. Before browser_autofill types a card into a page, the server decides
 * with the card's approval rule (vault-cards.ts cardApprovalDecision): "always" asks a person in
 * Approvals (polpo_approvals_list / polpo_approval_resolve, the dashboard, channel buttons);
 * "threshold" lets amounts below the card's automatic limit go ahead alone. Every attempt is a row in
 * the spending log (per card and per agent): when, agent, task, page origin, amount, approval id and
 * outcome. Never the card number or CVV: the server reads only the masked view here; the run that
 * types the card holds the secrets in its own resolved vault.
 *
 * The approval request carries no taskId on purpose: resolving a task-bound request moves the task
 * (approve → assigned, reject → back to pending with feedback). The task is in the payload, so the
 * approval card shows it, and the agent's run simply waits for the answer.
 *
 * Task runs reach this service over the notification socket (core/card-payment-bridge.ts); chats and
 * agent tests in the server process use it directly (cardPaymentsFor).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { ApprovalRequest, VaultEntry } from "@polpo-ai/core/types";
import {
  cardApprovalDecision, cardSpendingSettings, describeMaskedCard, formatMoney, maskedCardView, normalizeCurrency,
  type CardSpendingReader, type CardSpendOutcome, type CardSpendQuery, type CardSpendRecord,
} from "@polpo-ai/core/vault-cards";

/** The approval requests of card payments (Approvals → gate). */
export const CARD_PAYMENT_APPROVAL_GATE = "vault-card-payment";
/** Default and longest wait for a person's answer inside one browser_autofill call. */
export const CARD_APPROVAL_DEFAULT_WAIT_MS = 5 * 60_000;
export const CARD_APPROVAL_MAX_WAIT_MS = 30 * 60_000;
/** The log keeps the newest attempts. */
const MAX_RECORDS = 5_000;

// ─── The spending log ────────────────────────────────

/** The spending log in .polpo/card-spending.json (written only by the server process). */
export class FileCardSpendingStore implements CardSpendingReader {
  private readonly path: string;
  private records: CardSpendRecord[] | undefined;

  constructor(polpoDir: string) {
    this.path = join(polpoDir, "card-spending.json");
  }

  private load(): CardSpendRecord[] {
    if (this.records) return this.records;
    try {
      const raw = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf-8")) : [];
      this.records = Array.isArray(raw) ? raw.filter((r) => r && typeof r === "object" && typeof r.id === "string") : [];
    } catch {
      this.records = [];
    }
    return this.records;
  }

  private save(): void {
    const records = this.load();
    if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
    mkdirSync(join(this.path, ".."), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  async add(record: CardSpendRecord): Promise<CardSpendRecord> {
    this.load().push(record);
    this.save();
    return record;
  }

  async update(id: string, patch: Partial<CardSpendRecord>): Promise<CardSpendRecord | undefined> {
    const records = this.load();
    const i = records.findIndex((r) => r.id === id);
    if (i < 0) return undefined;
    records[i] = { ...records[i]!, ...patch, id, updatedAt: new Date().toISOString() };
    this.save();
    return records[i];
  }

  async get(id: string): Promise<CardSpendRecord | undefined> {
    return this.load().find((r) => r.id === id);
  }

  async byApproval(approvalId: string): Promise<CardSpendRecord | undefined> {
    return [...this.load()].reverse().find((r) => r.approvalId === approvalId);
  }

  async list(query: CardSpendQuery = {}): Promise<CardSpendRecord[]> {
    const limit = Math.max(1, Math.min(query.limit ?? 100, 1_000));
    const out: CardSpendRecord[] = [];
    const records = this.load();
    for (let i = records.length - 1; i >= 0 && out.length < limit; i--) {
      const r = records[i]!;
      if (query.agent && r.agent !== query.agent) continue;
      if (query.owner && r.owner !== query.owner) continue;
      if (query.service && r.service !== query.service) continue;
      if (query.taskId && r.taskId !== query.taskId) continue;
      if (query.outcome && r.outcome !== query.outcome) continue;
      out.push(r);
    }
    return out;
  }
}

// ─── Tool side ───────────────────────────────────────

/** What browser_autofill asks before typing a card. */
export interface CardPaymentRequest {
  /** The card's vault entry (the agent's own or one shared with it). */
  service: string;
  /** The page: its origin and title (the merchant). */
  origin?: string;
  title?: string;
  amount?: number;
  currency?: string;
  reason?: string;
  /** A previous call's pending approval: continue with it instead of asking again. */
  approvalId?: string;
  /** How long to wait for a person's answer in this call (default 5 min, max 30). */
  waitMs?: number;
}

export type CardPaymentAuthorization =
  | { ok: true; status: "approved"; spendId: string; approvedBy: "auto" | "person"; approvalId?: string; reason: string }
  | { ok: true; status: "pending"; spendId: string; approvalId: string; reason: string }
  | { ok: false; status: "rejected" | "error"; error: string; spendId?: string; approvalId?: string };

/** How a run asks for and reports a card payment (the server in-process, a task run over the socket). */
export interface CardPaymentAccess {
  authorize(req: CardPaymentRequest): Promise<CardPaymentAuthorization>;
  complete(spendId: string, result: { outcome: "filled" | "fill_failed"; filled?: string[]; error?: string }): Promise<void>;
}

/** Where a payment comes from (never from the tool call: from the run or chat). */
export interface CardPaymentOrigin { taskId?: string; missionId?: string; runId?: string; sessionId?: string }

// ─── Server side ─────────────────────────────────────

export interface CardPaymentDeps {
  polpoDir: string;
  vaultStore(): { getAllForAgent(agent: string): Promise<Record<string, VaultEntry>>; list(agent: string): Promise<Array<{ service: string; sharedFrom?: string }>> } | undefined;
  requestApproval(opts: { gateId: string; gateName: string; payload: unknown }): Promise<ApprovalRequest | null>;
  getApproval(id: string): Promise<ApprovalRequest | undefined>;
  /** Subscribe to resolved approvals (approval:resolved / approval:timeout). */
  onApprovalResolved(listener: (e: { requestId: string; status: string; resolvedBy?: string }) => void): void;
  emit?(event: "card-payment:changed", data: { id: string; agent: string; owner: string; service: string; outcome: CardSpendOutcome }): void;
  /** Poll interval while waiting (tests). */
  pollMs?: number;
}

function hostOf(origin: string | undefined): string {
  if (!origin) return "an unknown site";
  try { return new URL(origin).host || origin; } catch { return origin; }
}

export class CardPaymentService {
  readonly store: FileCardSpendingStore;
  private waiters = new Map<string, Set<(status: string, resolvedBy?: string) => void>>();

  constructor(private deps: CardPaymentDeps) {
    this.store = new FileCardSpendingStore(deps.polpoDir);
    deps.onApprovalResolved((e) => { void this.onResolved(e.requestId, e.status, e.resolvedBy); });
  }

  /** The access of one agent in one run or chat. */
  accessFor(agent: string, origin: CardPaymentOrigin | (() => CardPaymentOrigin) = {}): CardPaymentAccess {
    const o = () => (typeof origin === "function" ? origin() : origin);
    return {
      authorize: (req) => this.authorize(agent, o(), req),
      complete: (spendId, result) => this.complete(agent, spendId, result),
    };
  }

  private async onResolved(requestId: string, status: string, resolvedBy?: string): Promise<void> {
    const record = await this.store.byApproval(requestId);
    if (record && record.outcome === "pending") {
      const outcome: CardSpendOutcome = status === "approved" ? "approved" : status === "rejected" ? "rejected" : "expired";
      const updated = await this.store.update(record.id, {
        outcome, ...(resolvedBy ? { resolvedBy } : {}), ...(outcome === "approved" ? { approvedBy: "person" as const } : {}),
      });
      if (updated) this.changed(updated);
    }
    const waiting = this.waiters.get(requestId);
    if (waiting) for (const w of [...waiting]) w(status, resolvedBy);
  }

  private changed(r: CardSpendRecord): void {
    this.deps.emit?.("card-payment:changed", { id: r.id, agent: r.agent, owner: r.owner, service: r.service, outcome: r.outcome });
  }

  /** Wait for a person's answer: the event, or the store every few seconds, until `ms` passed. */
  private waitFor(approvalId: string, ms: number): Promise<{ status: string; resolvedBy?: string }> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (status: string, resolvedBy?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        this.waiters.get(approvalId)?.delete(listener);
        resolve({ status, ...(resolvedBy ? { resolvedBy } : {}) });
      };
      const listener = (status: string, resolvedBy?: string) => finish(status, resolvedBy);
      let set = this.waiters.get(approvalId);
      if (!set) { set = new Set(); this.waiters.set(approvalId, set); }
      set.add(listener);
      const timer = setTimeout(() => finish("pending"), Math.max(0, ms));
      const poll = setInterval(() => {
        void this.deps.getApproval(approvalId).then((r) => { if (r && r.status !== "pending") finish(r.status, r.resolvedBy); }).catch(() => undefined);
      }, this.deps.pollMs ?? 3_000);
      timer.unref?.();
      poll.unref?.();
    });
  }

  async authorize(agent: string, origin: CardPaymentOrigin, req: CardPaymentRequest): Promise<CardPaymentAuthorization> {
    const store = this.deps.vaultStore();
    if (!store) return { ok: false, status: "error", error: "the vault is not available on this server" };
    const service = String(req.service ?? "").trim();
    const entries = await store.getAllForAgent(agent).catch(() => ({} as Record<string, VaultEntry>));
    const entry = entries[service];
    if (!entry) return { ok: false, status: "error", error: `no vault entry "${service}" (vault_list shows your cards)` };
    if (entry.type !== "card") return { ok: false, status: "error", error: `vault entry "${service}" is not a payment card` };
    const owner = (await store.list(agent).catch(() => [])).find((e) => e.service === service)?.sharedFrom ?? agent;
    const view = maskedCardView(entry.credentials, entry.label);
    if (view.expired) return { ok: false, status: "error", error: `the card ${describeMaskedCard(view)} expired` };
    const card = { brand: view.brand, last4: view.last4, ...(view.label ? { label: view.label } : {}), ...(view.expiry ? { expiry: view.expiry } : {}) };
    const waitMs = Math.min(Math.max(req.waitMs ?? CARD_APPROVAL_DEFAULT_WAIT_MS, 0), CARD_APPROVAL_MAX_WAIT_MS);
    const amount = typeof req.amount === "number" && Number.isFinite(req.amount) && req.amount >= 0 ? req.amount : undefined;
    const currency = normalizeCurrency(req.currency);

    // continuing with an approval asked earlier
    if (req.approvalId) {
      const record = await this.store.byApproval(req.approvalId);
      if (!record || record.agent !== agent || record.service !== service) {
        return { ok: false, status: "error", error: `approval ${req.approvalId} is not a payment of yours with "${service}"` };
      }
      if (record.outcome === "filled") return { ok: false, status: "error", error: `approval ${req.approvalId} was already used: ask again for a new payment`, spendId: record.id };
      if (req.origin && record.origin && record.origin !== req.origin) {
        return { ok: false, status: "error", error: `approval ${req.approvalId} is for ${hostOf(record.origin)}, this page is ${hostOf(req.origin)}`, spendId: record.id };
      }
      return this.settle(record, req.approvalId, waitMs);
    }

    const decision = cardApprovalDecision(cardSpendingSettings(entry.credentials), { ...(amount !== undefined ? { amount } : {}), ...(currency ? { currency } : {}) });
    const base: CardSpendRecord = {
      id: nanoid(), at: new Date().toISOString(), agent, owner, service, card,
      ...(origin.taskId ? { taskId: origin.taskId } : {}), ...(origin.missionId ? { missionId: origin.missionId } : {}),
      ...(origin.runId ? { runId: origin.runId } : {}), ...(origin.sessionId ? { sessionId: origin.sessionId } : {}),
      ...(req.origin ? { origin: req.origin } : {}), ...(req.title ? { title: req.title.slice(0, 200) } : {}),
      ...(amount !== undefined ? { amount } : {}), ...(currency ? { currency } : {}),
      ...(req.reason ? { reason: req.reason.slice(0, 500) } : {}),
      decisionReason: decision.reason,
      outcome: decision.decision === "auto" ? "approved" : "pending",
      ...(decision.decision === "auto" ? { approvedBy: "auto" as const } : {}),
    };
    if (decision.decision === "auto") {
      await this.store.add(base);
      this.changed(base);
      return { ok: true, status: "approved", spendId: base.id, approvedBy: "auto", reason: decision.reason };
    }

    const money = amount !== undefined ? ` · ${formatMoney(amount, currency)}` : "";
    const summary = `${agent} wants to pay${amount !== undefined ? ` ${formatMoney(amount, currency)}` : ""} on ${hostOf(req.origin)}`
      + `${req.title ? ` ("${req.title.slice(0, 80)}")` : ""} with ${describeMaskedCard(card)}${req.reason ? `: ${req.reason.slice(0, 200)}` : ""}.`
      + `${origin.taskId ? ` Task ${origin.taskId}.` : ""} Approving lets the agent type the card on that page once; 3-D Secure, if asked, still arrives on the cardholder's phone.`;
    const request = await this.deps.requestApproval({
      gateId: CARD_PAYMENT_APPROVAL_GATE,
      gateName: `Card payment${money} on ${hostOf(req.origin)} · ${describeMaskedCard(card)}`,
      payload: {
        kind: "card_payment", agent, owner, service, card,
        ...(req.origin ? { origin: req.origin } : {}), ...(req.title ? { title: req.title.slice(0, 200) } : {}),
        ...(amount !== undefined ? { amount } : {}), ...(currency ? { currency } : {}),
        ...(req.reason ? { reason: req.reason.slice(0, 500) } : {}),
        ...(origin.taskId ? { taskId: origin.taskId } : {}), ...(origin.missionId ? { missionId: origin.missionId } : {}),
        ...(origin.sessionId ? { sessionId: origin.sessionId } : {}),
        spendId: base.id, decisionReason: decision.reason, summary,
      },
    });
    if (!request) return { ok: false, status: "error", error: "approvals are not available on this server, so the card cannot be used" };
    const record = await this.store.add({ ...base, approvalId: request.id });
    this.changed(record);
    return this.settle(record, request.id, waitMs);
  }

  /** The answer to a payment's approval, waiting up to `waitMs` for it. */
  private async settle(record: CardSpendRecord, approvalId: string, waitMs: number): Promise<CardPaymentAuthorization> {
    const current = await this.deps.getApproval(approvalId).catch(() => undefined);
    let status: string = current?.status ?? "pending";
    let resolvedBy = current?.resolvedBy;
    if (status === "pending" && waitMs > 0) ({ status, resolvedBy } = await this.waitFor(approvalId, waitMs));
    if (status === "pending") {
      return { ok: true, status: "pending", spendId: record.id, approvalId, reason: record.decisionReason ?? "the payment needs approval" };
    }
    if (status !== "approved") {
      const outcome: CardSpendOutcome = status === "rejected" ? "rejected" : "expired";
      if (record.outcome === "pending") {
        const u = await this.store.update(record.id, { outcome, ...(resolvedBy ? { resolvedBy } : {}) });
        if (u) this.changed(u);
      }
      const note = (await this.deps.getApproval(approvalId).catch(() => undefined))?.note;
      return {
        ok: false, status: status === "rejected" ? "rejected" : "error", spendId: record.id, approvalId,
        error: status === "rejected" ? `the payment was rejected${resolvedBy ? ` by ${resolvedBy}` : ""}${note ? `: ${note}` : ""}` : `the approval ${status === "timeout" ? "timed out" : "ended"} without a yes`,
      };
    }
    if (record.outcome === "pending") {
      const u = await this.store.update(record.id, { outcome: "approved", approvedBy: "person", ...(resolvedBy ? { resolvedBy } : {}) });
      if (u) this.changed(u);
    }
    return { ok: true, status: "approved", spendId: record.id, approvedBy: "person", approvalId, reason: `approved${resolvedBy ? ` by ${resolvedBy}` : ""}` };
  }

  async complete(agent: string, spendId: string, result: { outcome: "filled" | "fill_failed"; filled?: string[]; error?: string }): Promise<void> {
    const record = await this.store.get(spendId);
    if (!record || record.agent !== agent) return;
    if (record.outcome !== "approved" && record.outcome !== "fill_failed") return;
    const u = await this.store.update(spendId, {
      outcome: result.outcome === "filled" ? "filled" : "fill_failed",
      ...(result.filled ? { filled: result.filled.filter((f) => typeof f === "string").slice(0, 40) } : {}),
      ...(result.error ? { error: String(result.error).slice(0, 300) } : {}),
    });
    if (u) this.changed(u);
  }
}

const services = new Map<string, CardPaymentService>();

/** The server's card payment service for a .polpo directory (none in a task runner). */
export function registerCardPayments(polpoDir: string, service: CardPaymentService): () => void {
  services.set(polpoDir, service);
  return () => { if (services.get(polpoDir) === service) services.delete(polpoDir); };
}

export function cardPaymentsFor(polpoDir: string | undefined): CardPaymentService | undefined {
  return polpoDir ? services.get(polpoDir) : undefined;
}

/** The spending log of a .polpo directory (the server's own store when its service runs). */
export function cardSpendingFor(polpoDir: string): CardSpendingReader {
  return cardPaymentsFor(polpoDir)?.store ?? new FileCardSpendingStore(polpoDir);
}
