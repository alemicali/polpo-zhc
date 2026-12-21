import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildApprovalContext } from "@polpo-ai/core/approval-context";
import type { ApprovalContext, ApprovalRequest } from "@polpo-ai/react";

// ── SDK mock: the context hook and the client behind the default actions ──
const state = vi.hoisted(() => ({
  contexts: new Map<string, unknown>(),
  pending: [] as unknown[],
  calls: [] as Array<{ fn: string; args: unknown[] }>,
}));

vi.mock("@polpo-ai/react", () => {
  // one client, as the provider gives (effects depend on it)
  const client = {
    approveRequest: async (...args: unknown[]) => { state.calls.push({ fn: "approveRequest", args }); return {}; },
    rejectRequest: async (...args: unknown[]) => { state.calls.push({ fn: "rejectRequest", args }); return {}; },
    getApprovals: async () => state.pending,
  };
  return {
    usePolpo: () => ({ client }),
    useAgents: () => ({ agents: [{ name: "casa", identity: { displayName: "Atlas", title: "Assistente personale" } }] }),
    useEvents: () => ({ events: [] }),
    useApprovalContext: (id: string | null) => ({ context: id ? state.contexts.get(id) ?? null : null, isLoading: false, error: null, refetch: () => {} }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../src/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => <div data-md>{children}</div>,
}));

import { ApprovalCard, ApprovalCompactCard } from "../src/components/approvals/approval-card";
import { ChatApprovalCards } from "../src/components/approvals/approval-panels";
import { approvalAge, attachmentCountsLabel, attachmentGroups, cellNumber, parseCsv, pendingApprovalIds, sortRows } from "../src/lib/approvals";

// ── Fixtures: the two requests the owner designed for (sitoinchat) ──

const LOGO_RESULT = `Edile Costruzione ha già un logo, quindi non ho fatto proposte: l'ho ricostruito identico in vettoriale.

**SCELTA RICHIESTA: l'icona.** La scritta è troppo larga per l'icona della scheda del browser (favicon).
- **A, «EC»:** la E e la C prese dal logo stesso, oro su nero. **La raccomando:** il marchio e i colori restano uguali.
- **B, «MM»:** il monogramma già pubblicato dall'impresa sull'altro dominio.

In entrambi i casi il logo del sito resta la scritta oro.`;

const out = "/data/sitoinchat/.polpo/output/S3";
const logoRequest: ApprovalRequest = {
  id: "R1", gateId: "logo-scelta", gateName: "Logo: scegli la proposta o la versione del marchio", taskId: "S3", missionId: "M1",
  status: "pending", payload: { task: { id: "S3" } }, requestedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
};
const rankingRequest: ApprovalRequest = {
  id: "R2", gateId: "ranking-scelta", gateName: "Ranking: approva la proposta prima di scrivere", taskId: "T2",
  status: "pending", payload: null, requestedAt: new Date(Date.now() - 30 * 3600_000).toISOString(),
};

async function contexts(): Promise<{ logo: ApprovalContext; ranking: ApprovalContext }> {
  const logo = await buildApprovalContext(logoRequest as never, {
    getTask: async () => ({
      id: "S3", title: "LAV-001 · 4 · Logo: ricostruzione o proposte", description: "", assignTo: "claudio", missionId: "M1",
      dependsOn: [], status: "awaiting_approval", expectations: [], metrics: [], retries: 0, maxRetries: 2,
      result: { exitCode: 0, stdout: LOGO_RESULT, stderr: "", duration: 1 },
      outcomes: [
        { id: "o1", type: "file", label: "Esito fase 04", path: `${out}/ESITO-04.md`, size: 5708, producedAt: "" },
        { id: "o2", type: "media", label: "Tavola logo", path: `${out}/tavola-logo-LAV-001.png`, mimeType: "image/png", size: 313702, producedAt: "" },
        { id: "o3", type: "file", label: "logo.svg", path: `${out}/logo.svg`, mimeType: "image/svg+xml", size: 21657, producedAt: "" },
        { id: "o4", type: "media", label: "Confronto", path: `${out}/confronto.png`, mimeType: "image/png", producedAt: "" },
        { id: "o5", type: "file", label: "Sorgenti", path: `${out}/sorgenti.zip`, mimeType: "application/zip", size: 2048, producedAt: "" },
      ],
      createdAt: "", updatedAt: "",
    }),
    getMission: async () => ({ id: "M1", name: "LAV-001 · Edile costruzioni · Pavia" }),
    getAgent: async () => ({ name: "claudio", identity: { displayName: "Claudio" } }),
    canReject: async () => ({ allowed: true, rejectionCount: 0, maxRejections: 3 }),
  });
  const ranking = await buildApprovalContext(rankingRequest as never, {
    getTask: async () => ({
      id: "T2", title: "TP-91100G · Ranking: proposta", description: "", assignTo: "nina", dependsOn: [], status: "awaiting_approval",
      expectations: [], metrics: [], retries: 0, maxRetries: 2,
      result: { exitCode: 0, stdout: "## TP-91100G · Proposta\n\nSu **102 attività**, propongo **36 candidati lead**.", stderr: "", duration: 1 },
      outcomes: [{ id: "c1", type: "file", label: "Classifica", path: "/data/out/T2/ranking.csv", mimeType: "text/csv", size: 300, producedAt: "" }],
      createdAt: "", updatedAt: "",
    }),
  });
  return { logo: logo as unknown as ApprovalContext, ranking: ranking as unknown as ApprovalContext };
}

const CSV = "Pos.;Attività;Punti\n1;Ristorante Quartiere San Lorenzo;78\n2;Jekyll Pub;70\n3;\"Sapuri; Ristorante\";57\n10;Di Qua;30\n";

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.calls = [];
  state.pending = [];
  const { logo, ranking } = await contexts();
  state.contexts.set("R1", logo);
  state.contexts.set("R2", ranking);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("ranking.csv")) return new Response(CSV, { status: 200 });
    if (url.includes("/files/preview")) return new Response(JSON.stringify({ ok: true, data: { content: "# Esito\n\nSCELTA RICHIESTA in dettaglio" } }), { status: 200 });
    return new Response("", { status: 404 });
  }));
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(node: React.ReactNode) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const q = <T extends Element = HTMLElement>(sel: string) => container.querySelector<T>(sel);
const qa = (sel: string) => [...container.querySelectorAll<HTMLElement>(sel)];

describe("ApprovalCard (full)", () => {
  test("header: the gate's question, agent, task and mission links, code chip, waiting time", async () => {
    await render(<ApprovalCard request={logoRequest} />);
    expect(q("h3")!.textContent).toBe("Logo: scegli la proposta o la versione del marchio");
    expect(container.textContent).toContain("Claudio");
    expect(qa("[data-testid=approval-code]").map((e) => e.textContent)).toEqual(["LAV-001"]);
    expect(q<HTMLAnchorElement>('a[href="/tasks/S3"]')!.textContent).toContain("LAV-001 · 4 · Logo");
    expect(q<HTMLAnchorElement>('a[href="/missions/M1"]')!.textContent).toBe("LAV-001 · Edile costruzioni · Pavia");
    const age = q("[data-urgency]")!;
    expect(age.textContent).toBe("Waiting 3 h");
    expect(age.getAttribute("data-urgency")).toBe("waiting");
  });

  test("what is asked: the options, the recommended one highlighted with its reason", async () => {
    await render(<ApprovalCard request={logoRequest} />);
    expect(container.textContent).toContain("l'icona. La scritta è troppo larga");
    const a = q("[data-testid=approval-option-A]")!;
    const b = q("[data-testid=approval-option-B]")!;
    expect(a.textContent).toContain("«EC»");
    expect(a.getAttribute("data-recommended")).toBe("true");
    expect(a.textContent).toContain("Recommended");
    expect(a.textContent).toContain("Why: il marchio e i colori restano uguali.");
    expect(b.getAttribute("data-recommended")).toBeNull();
    expect(q('[role=radiogroup]')).not.toBeNull();
  });

  test("supporting material by kind: thumbnails, SVG through <img>, markdown rendered, other files as chips", async () => {
    await render(<ApprovalCard request={logoRequest} />);
    expect(container.textContent).toContain("2 images · 1 SVG · 1 document · 1 file");
    const images = q('section[data-kind="image"]')!;
    expect([...images.querySelectorAll("img")].map((i) => decodeURIComponent(i.getAttribute("src")!))).toEqual([
      `/api/v1/files/read?path=${out}/tavola-logo-LAV-001.png`,
      `/api/v1/files/read?path=${out}/confronto.png`,
    ]);
    const svg = q('section[data-kind="svg"] img')!;
    expect(decodeURIComponent(svg.getAttribute("src")!)).toBe(`/api/v1/files/read?path=${out}/logo.svg`);
    expect(q('section[data-kind="svg"] svg script')).toBeNull();
    expect(q('section[data-kind="markdown"] [data-md]')!.textContent).toContain("SCELTA RICHIESTA in dettaglio");
    const chip = q('section[data-kind="file"] [data-testid=approval-file-chip]')!;
    expect(chip.textContent).toContain("Sorgenti");
    expect(chip.textContent).toContain("ZIP · 2.0 KB");
    expect(chip.querySelector("a[download]")!.getAttribute("href")).toMatch(/download=1$/);
    // the raw payload only under the technical details, the result folded
    expect(container.textContent).toContain("Technical details");
    expect(container.textContent).toContain("Full result");
  });

  test("approve with a choice: picking A fills the note «Scelta: A «EC»», sent with the approval", async () => {
    const onApprove = vi.fn(async () => {});
    await render(<ApprovalCard request={logoRequest} onApprove={onApprove} />);
    const radio = q<HTMLInputElement>('[data-testid=approval-option-A] input[type=radio]')!;
    await act(async () => { radio.click(); });
    const note = q<HTMLTextAreaElement>("[data-testid=approval-note]")!;
    expect(note.value).toBe("Scelta: A «EC»");
    const approve = q<HTMLButtonElement>("[data-testid=approval-approve]")!;
    expect(approve.textContent).toBe("Approve with A «EC»");
    await act(async () => { approve.click(); });
    expect(onApprove).toHaveBeenCalledWith("R1", "Scelta: A «EC»");

    // switching to B replaces the prefilled note, a note of one's own stays
    await act(async () => { q<HTMLInputElement>('[data-testid=approval-option-B] input')!.click(); });
    expect(note.value).toBe("Scelta: B «MM»");
    await act(async () => { typeInto(note, "Scelta: B «MM», ma con l'oro del logo"); });
    await act(async () => { q<HTMLInputElement>('[data-testid=approval-option-A] input')!.click(); });
    expect(note.value).toBe("Scelta: B «MM», ma con l'oro del logo");
  });

  test("approve without options goes through the client by default; reject needs a note", async () => {
    await render(<ApprovalCard request={rankingRequest} />);
    const reject = q<HTMLButtonElement>("[data-testid=approval-reject]")!;
    await act(async () => { reject.click(); });
    expect(q("[role=alert]")!.textContent).toMatch(/Write what should change/);
    expect(state.calls).toEqual([]);
    await act(async () => { typeInto(q<HTMLTextAreaElement>("[data-testid=approval-note]")!, "Rivedi Ferlito"); });
    await act(async () => { q<HTMLButtonElement>("[data-testid=approval-reject]")!.click(); });
    expect(state.calls).toEqual([{ fn: "rejectRequest", args: ["R2", "Rivedi Ferlito", "ui-operator"] }]);
  });

  test("no options: the summary (first paragraph) and an overdue age", async () => {
    await render(<ApprovalCard request={rankingRequest} />);
    expect(q('section[aria-label="What is asked"]')!.textContent).toBe("Su **102 attività**, propongo **36 candidati lead**.");
    expect(q("[data-urgency]")!.getAttribute("data-urgency")).toBe("overdue");
    expect(qa("[data-testid=approval-code]").map((e) => e.textContent)).toEqual(["TP-91100G"]);
  });

  test("CSV: a small table of the first rows, sortable, with download", async () => {
    await render(<ApprovalCard request={rankingRequest} />);
    const csv = q("[data-testid=approval-csv]")!;
    const cells = () => [...csv.querySelectorAll("tbody tr")].map((tr) => tr.querySelector("td")!.textContent);
    expect([...csv.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["Pos.", "Attività", "Punti"]);
    expect(cells()).toEqual(["1", "2", "3", "10"]);
    expect(csv.textContent).toContain("Sapuri; Ristorante");
    const points = csv.querySelectorAll<HTMLButtonElement>("th button")[2]!;
    await act(async () => { points.click(); });
    expect(cells()).toEqual(["10", "3", "2", "1"]);
    await act(async () => { points.click(); });
    expect(cells()).toEqual(["1", "2", "3", "10"]);
    expect(csv.querySelector("a[download]")!.getAttribute("href")).toMatch(/ranking\.csv&download=1$/);
  });

  test("a resolved request shows who decided and its note, and loads the details on demand", async () => {
    await render(<ApprovalCard request={{ ...logoRequest, status: "approved", resolvedBy: "alessio", resolvedAt: new Date().toISOString(), note: "Scelta: A «EC»" }} />);
    expect(container.textContent).toContain("Approved");
    expect(container.textContent).toContain("Scelta: A «EC»");
    expect(q("[data-testid=approval-option-A]")).toBeNull();
    const show = qa("button").find((b) => b.textContent?.includes("Show what was asked"))!;
    await act(async () => { show.click(); });
    expect(q<HTMLInputElement>("[data-testid=approval-option-A] input")!.disabled).toBe(true);
    expect(q("[data-testid=approval-approve]")).toBeNull();
  });
});

describe("compact variant", () => {
  test("question, options with the recommendation, first image, counts, link to the full card", async () => {
    await render(<ApprovalCompactCard request={logoRequest} />);
    expect(q("h3")!.textContent).toBe("Logo: scegli la proposta o la versione del marchio");
    expect(q("[data-testid=approval-compact-recommendation]")!.textContent).toBe("A «EC» · B «MM» — recommended A");
    expect(q("[data-testid=approval-compact-counts]")!.textContent).toContain("2 images · 1 SVG · 1 document · 1 file");
    const img = q<HTMLImageElement>("img")!;
    expect(decodeURIComponent(img.getAttribute("src")!)).toContain("tavola-logo-LAV-001.png");
    expect(q<HTMLAnchorElement>('a[href="/approvals?request=R1"]')!.textContent).toContain("Review and decide");
    expect(q("[data-testid=approval-approve]")).toBeNull();
  });

  test("the chat shows compact cards for the pending ids a list returned", async () => {
    state.pending = [logoRequest, rankingRequest];
    await render(<ChatApprovalCards ids={["R2"]} />);
    const cards = qa("[data-testid=approval-compact]");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.textContent).toContain("Ranking: approva la proposta prima di scrivere");
  });
});

describe("approval helpers", () => {
  test("age and urgency", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    expect(approvalAge("2026-11-28T11:58:00Z", now)).toEqual({ label: "Waiting 2 min", urgency: "fresh", minutes: 2 });
    expect(approvalAge("2026-11-28T09:00:00Z", now).label).toBe("Waiting 3 h");
    expect(approvalAge("2026-11-26T09:00:00Z", now)).toMatchObject({ label: "Waiting 2 d", urgency: "overdue" });
  });

  test("CSV parsing: delimiter guess, quotes, Italian numbers", () => {
    const p = parseCsv(CSV);
    expect(p.header).toEqual(["Pos.", "Attività", "Punti"]);
    expect(p.rows[2]).toEqual(["3", "Sapuri; Ristorante", "57"]);
    expect(parseCsv('a,b\n"x ""y""",2\n').rows).toEqual([['x "y"', "2"]]);
    expect(parseCsv("a\n1\n2\n3\n", 2)).toMatchObject({ rows: [["1"], ["2"]], truncated: true });
    expect(cellNumber("1.234,5")).toBe(1234.5);
    expect(cellNumber("1,234.5")).toBe(1234.5);
    expect(cellNumber("Pavia")).toBeUndefined();
    expect(sortRows([["b"], ["10"], ["a"], ["9"]], 0, "asc").map((r) => r[0])).toEqual(["9", "10", "a", "b"]);
  });

  test("attachment groups and counts", async () => {
    const { logo } = await contexts();
    expect(attachmentGroups(logo.attachments).map((g) => g.kind)).toEqual(["image", "svg", "markdown", "file"]);
    expect(attachmentCountsLabel(logo.attachments)).toBe("2 images · 1 SVG · 1 document · 1 file");
  });

  test("pending ids in the chat tool's and the MCP tool's lists", () => {
    expect(pendingApprovalIds("2 approval(s):\n[zSED-fcukLhk51t913qea] PENDING  gate: Logo\n    Logo · options: A / B\n[p70KSKX-0oHwtzg5kz-DP] APPROVED gate: Ranking")).toEqual(["zSED-fcukLhk51t913qea"]);
    expect(pendingApprovalIds("- zSED-fcukLhk51t913qea [pending] Logo (task S3)\n  asked: l'icona")).toEqual(["zSED-fcukLhk51t913qea"]);
    expect(pendingApprovalIds("No approval requests found.")).toEqual([]);
  });
});

describe("a plan to approve (intent)", () => {
  const MESSAGE = "Buonasera Sara, considerando anche la spesa per il passaggio di proprietà, posso venirle incontro e scendere a 2.800 €. È il massimo che riesco a fare. Se per lei va bene, possiamo sentirci telefonicamente.";
  const intent: ApprovalRequest = {
    id: "I1", gateId: "autonomy-intent", gateName: "Atlas proposes: Inviare a Sara la proposta", kind: "intent", status: "pending",
    payload: { kind: "autonomy_intent", steps: [], intentId: "int_1" }, requestedAt: new Date().toISOString(),
    origin: { agent: "casa", sessionId: "s1" },
    preview: {
      title: "Atlas proposes: Inviare a Sara la proposta",
      summary: "Un solo messaggio inviato e verificato nella chat di Sara.",
      fields: [
        { label: "Tools", value: "browser_*" },
        { label: "Kinds of action", value: "read, communicate" },
        { label: "Sites", value: "www.subito.it, areariservata.subito.it" },
        { label: "Recipients", value: "sara · Subito · Toyota Aygo" },
        { label: "Irreversible actions", value: "1" },
        { label: "Must show: destinatario", value: "sara" },
        { label: "Must show: annuncio", value: "https://www.subito.it/vi/672628901.htm" },
        { label: "Must show: prezzo privato", value: "2.800 €" },
        { label: "Must show: messaggio", value: MESSAGE },
        { label: "Must show: allegati", value: "Nessuno" },
        { label: "Proof", value: "Verifica del messaggio in uscita nella conversazione." },
      ],
    },
  } as ApprovalRequest;

  test("the words it will send as a quote, every detail, its limits in words and how it proves it", async () => {
    await render(<ApprovalCard request={intent} />);
    const quote = q("[data-testid=action-quote]")!;
    expect(quote.textContent).toContain("Messaggio");
    expect(quote.textContent).toContain(MESSAGE);
    const facts = q("[data-testid=action-facts]")!.textContent!;
    for (const text of ["Destinatario", "sara", "Prezzo privato", "2.800 €", "Allegati", "Nessuno", "subito.it/vi/672628901.htm"]) expect(facts).toContain(text);
    const limits = q("[data-testid=intent-limits]")!.textContent!;
    expect(limits).toContain("Browser");
    expect(limits).toContain("Read, communicate");
    expect(limits).toContain("At most 1");
    expect(limits).toContain("areariservata.subito.it");
    expect(q("[data-testid=intent-proof]")!.textContent).toContain("Verifica del messaggio in uscita");
  });
});
