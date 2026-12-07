import { describe, expect, it } from "vitest";
import {
  approvalAttachmentKind,
  approvalAttachments,
  approvalChoiceNote,
  approvalCodes,
  approvalContextLine,
  approvalQuestion,
  buildApprovalContext,
  extractApprovalDecision,
  firstParagraph,
  rewriteOutcomeLinks,
} from "@polpo-ai/core";
import type { ApprovalRequest, Task, TaskOutcome } from "@polpo-ai/core";

/** The logo task's final message on sitoinchat (LAV-001, phase 04), trimmed. */
const LOGO_RESULT = `Edile Costruzione ha già un logo, quindi non ho fatto proposte: l'ho ricostruito identico in vettoriale. Mi fermo per una scelta sull'icona del sito.

**Sorgente.** È la scritta «EDILE COSTRUZIONE / Di Merlini Monica», oro su nero.

**SCELTA RICHIESTA: l'icona.** La scritta è troppo larga per l'icona della scheda del browser (favicon) e per le icone quadrate.
- **A, «EC»:** la E e la C prese dal logo stesso, oro su nero. **La raccomando:** il marchio e i colori restano uguali in intestazione, piè di pagina e icona.
- **B, «MM»:** il monogramma già pubblicato dall'impresa sull'altro dominio, edilecostruzionemm.it. È però un altro marchio, in un altro oro (#D4A373): nel sito ci sarebbero due identità.

In entrambi i casi il logo del sito resta la scritta oro dell'intestazione.

I file sono in \`/volumes/research/lead/LAV-001/logo/\`.`;

/** The ranking task's final message (TP-91100G): no options, a proposal to approve. */
const RANKING_RESULT = `## TP-91100G · Proposta di ranking

Su **102 attività da valutare**, propongo **36 candidati lead, 23 da verificare e 43 scarti**. Tutti i candidati risultano ancora «trovata» nel censimento.

| Pos. | Attività | Fascia | Punti |
|---:|---|:---:|---:|
| 1 | **TP-91100G-082 · Ristorante Quartiere San Lorenzo** | A | 78 |

[Classifica completa](/data/sitoinchat/.polpo/output/oUfF3BxFICx6zMbzQNeJX/ranking-TP-91100G.csv) · [OSM](https://www.openstreetmap.org/)`;

const out = (o: Partial<TaskOutcome> & { id: string; label: string; type: TaskOutcome["type"] }): TaskOutcome => ({ producedAt: "2026-11-28T15:37:13.533Z", ...o });

const LOGO_OUTCOMES: TaskOutcome[] = [
  out({ id: "esito", type: "file", label: "Esito fase 04", path: "/data/sitoinchat/.polpo/output/S3/ESITO-04.md", size: 5708 }),
  out({ id: "tavola", type: "media", label: "Tavola logo", path: "/data/sitoinchat/.polpo/output/S3/tavola-logo-LAV-001.png", mimeType: "image/png", size: 313702 }),
  out({ id: "logo", type: "file", label: "logo.svg", path: "/data/sitoinchat/.polpo/output/S3/logo.svg", mimeType: "image/svg+xml", size: 21657 }),
  out({ id: "confronto", type: "media", label: "Confronto", path: "/data/sitoinchat/.polpo/output/S3/confronto.png", mimeType: "image/png" }),
];

describe("extractApprovalDecision", () => {
  it("reads the SCELTA RICHIESTA block: question, A/B options and the recommended one", () => {
    const d = extractApprovalDecision([LOGO_RESULT]);
    expect(d.kind).toBe("choice");
    expect(d.prompt).toMatch(/^l'icona\. La scritta è troppo larga/);
    expect(d.options.map((o) => [o.key, o.label])).toEqual([["A", "EC"], ["B", "MM"]]);
    expect(d.recommended).toBe("A");
    expect(d.options[0].recommended).toBe(true);
    expect(d.options[1].recommended).toBeUndefined();
    expect(d.options[0].detail).toBe("la E e la C prese dal logo stesso, oro su nero.");
    expect(d.recommendationReason).toMatch(/^il marchio e i colori restano uguali/);
    expect(d.options[1].detail).toMatch(/monogramma già pubblicato/);
    expect(d.summary).toMatch(/^Edile Costruzione ha già un logo/);
  });

  it("reads inline options and «raccomando A» after them", () => {
    const d = extractApprovalDecision(["Fatto.\n\nSCELTA RICHIESTA: quale icona? A «EC» dal logo, B «MM» dall'altro dominio, raccomando A"]);
    expect(d.kind).toBe("choice");
    expect(d.options.map((o) => o.label)).toEqual(["EC", "MM"]);
    expect(d.recommended).toBe("A");
    expect(d.prompt).toBe("quale icona?");
  });

  it("finds the block in a text outcome when the result has none, and an English recommendation", () => {
    const d = extractApprovalDecision([
      "All done, see the proposal.",
      "DECISION REQUIRED: which palette\n- A) Warm: terracotta and cream\n- B) Cold: navy and grey\n\nRecommendation: B",
    ]);
    expect(d.options.map((o) => [o.key, o.label, o.detail])).toEqual([["A", "Warm", "terracotta and cream"], ["B", "Cold", "navy and grey"]]);
    expect(d.recommended).toBe("B");
    expect(d.summary).toBe("All done, see the proposal.");
  });

  it("without options: the summary is the first prose paragraph (headings and tables skipped)", () => {
    const d = extractApprovalDecision([RANKING_RESULT]);
    expect(d.kind).toBe("summary");
    expect(d.options).toEqual([]);
    expect(d.summary).toMatch(/^Su \*\*102 attività da valutare\*\*/);
  });

  it("nothing to read: an empty summary decision", () => {
    expect(extractApprovalDecision([undefined, ""])).toEqual({ kind: "summary", options: [] });
    expect(firstParagraph("# Only a heading")).toBeUndefined();
  });
});

describe("approval header and attachments", () => {
  it("the question is the gate's name; a slug becomes words", () => {
    expect(approvalQuestion("Logo: scegli la proposta o la versione del marchio", "logo-scelta")).toBe("Logo: scegli la proposta o la versione del marchio");
    expect(approvalQuestion("logo-scelta")).toBe("Logo scelta");
    expect(approvalQuestion("", "ranking-scelta")).toBe("Ranking scelta");
  });

  it("finds lead and zone codes in the title", () => {
    expect(approvalCodes("LAV-001 · 4 · Logo: ricostruzione o proposte")).toEqual(["LAV-001"]);
    expect(approvalCodes("TP-91100G · Ranking: proposta")).toEqual(["TP-91100G"]);
    expect(approvalCodes("RM-00141A-085 · AutolavaggioJonio · logo (04)")).toEqual(["RM-00141A-085"]);
    expect(approvalCodes("Zone: divisione e proposta")).toEqual([]);
  });

  it("classifies outcomes by kind and gives files API urls, never a bare path", () => {
    expect(approvalAttachmentKind({ type: "media", mimeType: "image/png", path: "/x/a.png", label: "a" })).toBe("image");
    expect(approvalAttachmentKind({ type: "file", mimeType: "image/svg+xml", path: "/x/logo.svg", label: "l" })).toBe("svg");
    expect(approvalAttachmentKind({ type: "file", mimeType: "text/csv", path: "/x/r.csv", label: "r" })).toBe("csv");
    expect(approvalAttachmentKind({ type: "file", path: "/x/ESITO.md", label: "e" })).toBe("markdown");
    expect(approvalAttachmentKind({ type: "file", path: "/x/numeri.pdf", label: "p" })).toBe("pdf");
    expect(approvalAttachmentKind({ type: "text", text: "hi", label: "t" })).toBe("text");
    expect(approvalAttachmentKind({ type: "json", label: "j" })).toBe("json");
    expect(approvalAttachmentKind({ type: "url", url: "https://x", label: "u" })).toBe("url");
    expect(approvalAttachmentKind({ type: "file", path: "/x/archive.zip", label: "z" })).toBe("file");

    const [esito, tavola] = approvalAttachments(LOGO_OUTCOMES);
    expect(esito).toMatchObject({ kind: "markdown", fileName: "ESITO-04.md", fileUrl: "/api/v1/files/read?path=%2Fdata%2Fsitoinchat%2F.polpo%2Foutput%2FS3%2FESITO-04.md" });
    expect(tavola.downloadUrl).toMatch(/download=1$/);
  });

  it("rewrites links to outcome files to the files API, leaves the web alone", () => {
    const md = rewriteOutcomeLinks(RANKING_RESULT, []);
    expect(md).toContain("](/api/v1/files/read?path=%2Fdata%2Fsitoinchat%2F.polpo%2Foutput%2FoUfF3BxFICx6zMbzQNeJX%2Franking-TP-91100G.csv)");
    expect(md).toContain("](https://www.openstreetmap.org/)");
  });

  it("the choice note names the option", () => {
    expect(approvalChoiceNote({ key: "A", label: "EC" })).toBe("Scelta: A «EC»");
    expect(approvalChoiceNote({ key: "B", label: "MM" }, "va bene così")).toBe("Scelta: B «MM». va bene così");
  });
});

describe("buildApprovalContext", () => {
  const task: Task = {
    id: "S3", title: "LAV-001 · 4 · Logo: ricostruzione o proposte", description: "", assignTo: "claudio",
    group: "LAV-001 · Edile costruzioni · Pavia", missionId: "M1", dependsOn: [], status: "awaiting_approval",
    expectations: [], metrics: [], retries: 0, maxRetries: 2, outcomes: LOGO_OUTCOMES,
    result: { exitCode: 0, stdout: LOGO_RESULT, stderr: "", duration: 1 },
    createdAt: "2026-11-28T15:14:09.177Z", updatedAt: "2026-11-28T15:37:43.758Z",
  };
  const request: ApprovalRequest = {
    id: "R1", gateId: "logo-scelta", gateName: "Logo: scegli la proposta o la versione del marchio", taskId: "S3",
    status: "pending", payload: { task: { ...task, title: "old snapshot title" } }, requestedAt: "2026-11-28T15:37:43.758Z",
  };

  it("joins the live task, mission, agent, gate, decision and attachments", async () => {
    const ctx = await buildApprovalContext(request, {
      getTask: async (id) => (id === "S3" ? task : undefined),
      getMission: async () => ({ id: "M1", name: "LAV-001 · sito completo", status: "active" }),
      getAgent: async () => ({ name: "claudio", identity: { displayName: "Claudio", avatar: ".polpo/avatars/claudio.png", color: "agent3" } }),
      getGate: () => ({ id: "logo-scelta", name: "Logo", handler: "human", hook: "task:complete", maxRevisions: 3, includeOutcomes: true }),
      canReject: async () => ({ allowed: true, rejectionCount: 1, maxRejections: 3 }),
    });
    expect(ctx.question).toBe("Logo: scegli la proposta o la versione del marchio");
    expect(ctx.task?.title).toBe("LAV-001 · 4 · Logo: ricostruzione o proposte");
    expect(ctx.codes).toEqual(["LAV-001"]);
    expect(ctx.mission).toEqual({ id: "M1", name: "LAV-001 · sito completo", status: "active" });
    expect(ctx.agent).toEqual({ name: "claudio", displayName: "Claudio", avatar: ".polpo/avatars/claudio.png", color: "agent3" });
    expect(ctx.gate?.hook).toBe("task:complete");
    expect(ctx.decision.recommended).toBe("A");
    expect(ctx.attachments.map((a) => a.kind)).toEqual(["markdown", "image", "svg", "image"]);
    expect(ctx.rejections).toEqual({ count: 1, max: 3, allowed: true });
    expect(ctx.fromSnapshot).toBeUndefined();
    expect(approvalContextLine(ctx)).toContain("A «EC» (recommended) / B «MM»");
  });

  it("falls back to the payload snapshot when the task is gone", async () => {
    const ctx = await buildApprovalContext(request, { getTask: async () => undefined });
    expect(ctx.fromSnapshot).toBe(true);
    expect(ctx.task?.title).toBe("old snapshot title");
    expect(ctx.mission).toEqual({ id: "M1", name: "LAV-001 · Edile costruzioni · Pavia" });
    expect(ctx.decision.options).toHaveLength(2);
  });

  it("a request about no task (an escalation) still reads", async () => {
    const ctx = await buildApprovalContext({ id: "E1", gateId: "escalation", gateName: "escalation-human", status: "pending", payload: null, requestedAt: "2026-11-28T10:00:00Z" });
    expect(ctx.question).toBe("Escalation human");
    expect(ctx.task).toBeUndefined();
    expect(ctx.attachments).toEqual([]);
    expect(ctx.decision).toEqual({ kind: "summary", options: [] });
  });
});

describe("GET /approvals/:id/context", () => {
  it("returns the context, or 404 for an unknown request", async () => {
    const { approvalRoutes } = await import("@polpo-ai/server");
    const context = { question: "Logo?", codes: [], attachments: [], decision: { kind: "summary", options: [] } };
    const app = approvalRoutes(() => ({
      getAllApprovals: async () => [],
      getApprovalRequest: async () => undefined,
      approveRequest: async () => null,
      rejectRequest: async () => null,
      canRejectRequest: async () => ({ allowed: false }),
      getApprovalContext: async (id: string) => (id === "R1" ? context : undefined),
    }));
    const found = await app.request("/R1/context");
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ ok: true, data: context });
    expect((await app.request("/nope/context")).status).toBe(404);
  });
});

describe("choice shapes the agents write (sitoinchat 04.2, 29/11–07/12)", () => {
  const read = (block: string) => extractApprovalDecision([`Fatto.\n\n${block}\n\n[Tavola](/x.png)`]);
  const keys = (block: string) => read(block).options.map((o) => `${o.key}:${o.label}`);

  it("A · name, B · name o C · name, with a later «raccomando A · …»", () => {
    const d = read("SCELTA RICHIESTA: A · Il fascicolo, B · Le iniziali o C · La firma con palette rivista. Raccomando **A · Il fascicolo** per la composizione orizzontale.");
    expect(d.kind).toBe("choice");
    expect(d.options.map((o) => `${o.key}:${o.label}`)).toEqual(["A:Il fascicolo", "B:Le iniziali", "C:La firma con palette rivista"]);
    expect(d.recommended).toBe("A");
  });

  it("bold options with an em dash and (raccomandata)", () => {
    const d = read("SCELTA RICHIESTA: **A — bianco e arancio (raccomandata)**, usata nell’intestazione e nel footer del sito, oppure **B — marrone e arancio**, usata su fondo chiaro.");
    expect(d.options.map((o) => `${o.key}:${o.label}`)).toEqual(["A:bianco e arancio", "B:marrone e arancio"]);
    expect(d.recommended).toBe("A");
  });

  it("bold keys followed by their text", () => {
    const d = read("SCELTA RICHIESTA: **A**, marchio nero e bordeaux, oppure **B**, marchio grigio e bordeaux. Raccomando **A** perché è in uso nella testata.");
    expect(d.options.map((o) => `${o.key}:${o.label}`)).toEqual(["A:marchio nero e bordeaux", "B:marchio grigio e bordeaux"]);
    expect(d.recommended).toBe("A");
  });

  it("keys only: A, B o C with the recommendation after", () => {
    const d = read("**SCELTA RICHIESTA:** A, B o C. **Raccomandazione: B**, perché tiene insieme nome e mestiere.");
    expect(d.options.map((o) => o.key)).toEqual(["A", "B", "C"]);
    expect(d.recommended).toBe("B");
  });

  it("loose keys in sequence and a slash list", () => {
    expect(keys("**SCELTA RICHIESTA:** A completa (raccomandata), B compatta o C orizzontale. A conserva il monogramma.")).toEqual(["A:completa", "B:compatta", "C:orizzontale"]);
    expect(keys("SCELTA RICHIESTA: **A · La veranda** / **B · D e C** / **C · La firma tipografica**.")).toEqual(["A:La veranda", "B:D e C", "C:La firma tipografica"]);
    expect(keys("SCELTA RICHIESTA: A oppure B come logo del sito. Ti consiglio la A.")).toEqual(["A:Opzione A", "B:Opzione B"]);
  });

  it("keys with a digit and bullet options with a middle dot", () => {
    expect(keys("**SCELTA RICHIESTA:** A4 «Dialogo», B4 «Iniziali incise» o C4 «Firma tipografica».")).toEqual(["A4:Dialogo", "B4:Iniziali incise", "C4:Firma tipografica"]);
    const d = read("**SCELTA RICHIESTA:** il passo 04.3 attende la decisione.\n\n- **A · Marchio verticale a colori di Facebook.** Raccomandato perché completo.\n- **B · Versione esatta della targa** di luglio.");
    expect(d.options.map((o) => `${o.key}:${o.label}`)).toEqual(["A:Marchio verticale a colori di Facebook", "B:Versione esatta della targa di luglio"]);
    expect(d.recommended).toBe("A");
  });

  it("«Nessuna scelta richiesta» and prose with a single letter are not a choice", () => {
    expect(read("**Nessuna scelta richiesta.** Il vettore è pronto per il passo 04.3.").kind).toBe("summary");
    expect(read("SCELTA RICHIESTA: raccomando la versione tipografica per il sito.").kind).toBe("summary");
  });
});

