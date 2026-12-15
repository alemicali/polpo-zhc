import { describe, it, expect } from "vitest";
import { TypedEmitter } from "../core/events.js";
import { NotificationRouter } from "../notifications/index.js";
import { defaultTitle, defaultBody, type TemplateContext } from "../notifications/templates.js";
import type { NotificationsConfig, NotificationLanguage } from "../core/types.js";
import type { NotificationChannel, Notification } from "../notifications/types.js";
import { normalizeNotificationLanguage } from "@polpo-ai/core";

const text = (event: string, data: unknown, language?: NotificationLanguage, names?: TemplateContext["names"]) => {
  const ctx: TemplateContext = { event, data, severity: "info", language, names };
  return { title: defaultTitle(ctx), body: defaultBody(ctx) };
};

const task = (over: Record<string, unknown> = {}) => ({ id: "t-9f3k", title: "Controlla la stampante", assignTo: "pa", status: "done", ...over });

describe("default notification texts", () => {
  it("agent finished well: who, what, how long — no exit code", () => {
    const data = { taskId: "t-9f3k", agentName: "pa", exitCode: 0, duration: 125_000 };
    expect(text("agent:finished", data, "it", { taskTitle: "Controlla la stampante" })).toEqual({
      title: "✅ pa ha finito «Controlla la stampante»", body: "Ci ha messo 2 min.",
    });
    expect(text("agent:finished", data, "en", { taskTitle: "Controlla la stampante" })).toEqual({
      title: "✅ pa finished “Controlla la stampante”", body: "Took 2 min.",
    });
  });

  it("agent finished with an error", () => {
    const data = { taskId: "t-9f3k", agentName: "w3d", exitCode: 1, duration: 30_000 };
    const itText = text("agent:finished", data, "it", { taskTitle: "Rifai il logo" });
    expect(itText.title).toBe("❌ w3d non è riuscito a finire «Rifai il logo»");
    expect(itText.body).toBe("Si è fermato con un errore dopo 30 s. Apri l'attività per i dettagli.");
    const enText = text("agent:finished", data, "en", { taskTitle: "Rifai il logo" });
    expect(enText.title).toBe("❌ w3d could not finish “Rifai il logo”");
    expect(`${enText.title} ${enText.body}`).not.toMatch(/exit|t-9f3k/);
  });

  it("without a title it says 'a task', never the id", () => {
    const { title } = text("agent:finished", { taskId: "t-9f3k", agentName: "pa", exitCode: 0, duration: 1000 }, "it");
    expect(title).toBe("✅ pa ha finito un'attività");
  });

  it("task done and failed (no state-machine jargon)", () => {
    expect(text("task:transition", { taskId: "t-9f3k", from: "review", to: "done", task: task() }, "it")).toEqual({
      title: "✅ «Controlla la stampante» completata", body: "Fatta da pa.",
    });
    expect(text("task:transition", { taskId: "t-9f3k", from: "review", to: "done", task: task() }, "en").title).toBe("✅ “Controlla la stampante” done");
    const failed = text("task:transition", { taskId: "t-9f3k", from: "in_progress", to: "failed", task: task({ status: "failed" }), reason: "Il toner è finito" }, "it");
    expect(failed).toEqual({ title: "❌ «Controlla la stampante» non riuscita", body: "Il toner è finito" });
    expect(text("task:transition", { taskId: "t-9f3k", from: "in_progress", to: "failed", task: task() }, "en").body).toBe("Open it to see what happened.");
  });

  it("task assigned and started read as sentences", () => {
    const assigned = text("task:transition", { taskId: "t", from: "pending", to: "assigned", task: task() }, "it");
    expect(assigned.title).toBe("📋 «Controlla la stampante» assegnata a pa");
    expect(assigned.title).not.toMatch(/pending|assigned|→/);
    expect(text("task:transition", { taskId: "t", from: "assigned", to: "in_progress", task: task() }, "en").title)
      .toBe("▶️ pa started “Controlla la stampante”");
  });

  it("mission completed: its name and how many tasks passed or failed", () => {
    const report = {
      missionId: "m1", group: "Lead Trapani", allPassed: false, totalDuration: 0, filesCreated: [], filesEdited: [], avgScore: 3.8,
      tasks: [
        { title: "a", status: "done", duration: 1, filesCreated: [], filesEdited: [] },
        { title: "b", status: "done", duration: 1, filesCreated: [], filesEdited: [] },
        { title: "c", status: "failed", duration: 1, filesCreated: [], filesEdited: [] },
      ],
    };
    const failedIt = text("mission:completed", { missionId: "m1", group: "Lead Trapani", allPassed: false, report }, "it");
    expect(failedIt.title).toBe("❌ Missione «Lead Trapani» non riuscita");
    expect(failedIt.body).toBe("2 attività completate, 1 non riuscita.\nVoto medio: 3,8/5.\nApri la missione per vedere cosa non è andato.");
    const failedEn = text("mission:completed", { missionId: "m1", group: "Lead Trapani", allPassed: false, report }, "en");
    expect(failedEn.title).toBe("❌ Mission “Lead Trapani” failed");
    expect(failedEn.body.split("\n")[0]).toBe("2 tasks done, 1 failed.");

    const ok = { ...report, allPassed: true, avgScore: undefined, tasks: report.tasks.slice(0, 1) };
    expect(text("mission:completed", { missionId: "m1", group: "Lead Trapani", allPassed: true, report: ok }, "it")).toEqual({
      title: "✅ Missione «Lead Trapani» completata", body: "1 attività completata.",
    });
    expect(text("mission:completed", { missionId: "m1", group: "Lead Trapani", allPassed: true, report: ok }, "en").title)
      .toBe("✅ Mission “Lead Trapani” completed");
  });

  it("approval requested names the task and the check", () => {
    const data = { requestId: "r1", gateId: "g1", gateName: "Revisione testi", taskId: "t-9f3k", missionId: "m1" };
    const itText = text("approval:requested", data, "it", { taskTitle: "Scrivi la home", missionName: "Sito Bar Roma" });
    expect(itText.title).toBe("🔔 Da approvare: «Scrivi la home»");
    expect(itText.body).toBe("Il controllo «Revisione testi» aspetta un tuo sì o no.\nMissione: «Sito Bar Roma».\nAprila per approvare o rifiutare.");
    const enText = text("approval:requested", data, "en", { taskTitle: "Scrivi la home" });
    expect(enText.title).toBe("🔔 Needs your approval: “Scrivi la home”");
    expect(enText.body).not.toMatch(/t-9f3k|m1/);
  });

  it("question asked: who asks, on what, and the question", () => {
    const data = { taskId: "t-9f3k", question: "Quale colore usiamo per il logo?" };
    expect(text("task:question", data, "it", { taskTitle: "Rifai il logo", agentName: "w3d" })).toEqual({
      title: "❓ w3d ha una domanda su «Rifai il logo»", body: "Quale colore usiamo per il logo?",
    });
    expect(text("task:question", data, "en", { taskTitle: "Rifai il logo", agentName: "w3d" }).title).toBe("❓ w3d has a question about “Rifai il logo”");
  });

  it("budget, timeout and stale agents use plain words and an outcome emoji", () => {
    expect(text("mission:budget-exceeded", { missionId: "m1", name: "Lead Trapani", spentUsd: 12.3, budgetUsd: 10, reason: "x" }, "it").title)
      .toBe("💸 «Lead Trapani» ha finito il budget");
    expect(text("task:timeout", { taskId: "t", elapsed: 1_900_000, timeout: 1_800_000 }, "en", { taskTitle: "Report", agentName: "pa" }).body)
      .toBe("pa worked 32 min, past the 30 min limit, and was stopped.");
    expect(text("agent:stale", { taskId: "t", agentName: "pa", idleMs: 360_000, action: "warning" }, "it", { taskTitle: "Report" }).title)
      .toBe("😴 pa è fermo da 6 min su «Report»");
  });

  it("cuts long titles with …", () => {
    const long = "Scrivi tutti i testi della pagina contatti del sito della pizzeria";
    const { title } = text("task:transition", { taskId: "t", from: "review", to: "done", task: task({ title: long }) }, "it");
    expect(title).toBe("✅ «Scrivi tutti i testi della pagina conta…» completata");
    expect(title.length).toBeLessThanOrEqual(60);
  });

  it("defaults to English", () => {
    expect(text("agent:spawned", { taskId: "t", agentName: "pa", taskTitle: "Report" }).title).toBe("▶️ pa started “Report”");
  });

  it("an event without its own text shows its label and no ids", () => {
    const { title, body } = text("schedule:expired", { scheduleId: "s1", missionId: "m1", endDate: "2026-12-31" }, "en");
    expect(title).toBe("ℹ️ Schedule expired");
    expect(body).toBe("endDate: 2026-12-31");
  });
});

describe("notification language setting", () => {
  it("normalizes the setting", () => {
    expect(normalizeNotificationLanguage("it")).toBe("it");
    expect(normalizeNotificationLanguage("it-IT")).toBe("it");
    expect(normalizeNotificationLanguage("EN")).toBe("en");
    expect(normalizeNotificationLanguage("fr")).toBeUndefined();
    expect(normalizeNotificationLanguage(undefined)).toBeUndefined();
  });

  class MockChannel implements NotificationChannel {
    readonly type = "mock";
    sent: Notification[] = [];
    async send(n: Notification): Promise<void> { this.sent.push(n); }
    async test(): Promise<boolean> { return true; }
  }

  function routerWith(config: Partial<NotificationsConfig>, template?: string) {
    const emitter = new TypedEmitter();
    const router = new NotificationRouter(emitter);
    const channel = new MockChannel();
    router.init({
      channels: { mock: { type: "webhook", url: "http://test" } },
      rules: [{ id: "r", name: "agents", events: ["agent:finished"], channels: ["mock"], ...(template ? { template } : {}) }],
      ...config,
    });
    router.registerChannel("mock", channel);
    router.start();
    return { emitter, router, channel };
  }

  const flush = () => new Promise((r) => setTimeout(r, 10));

  it("is English when not set, Italian when set, and looks up names behind ids", async () => {
    const en = routerWith({});
    expect(en.router.getLanguage()).toBe("en");

    const itR = routerWith({ language: "it" });
    expect(itR.router.getLanguage()).toBe("it");
    itR.router.setNameResolver(async () => ({ taskTitle: "Controlla la stampante" }));
    itR.emitter.emit("agent:finished", { taskId: "t-9f3k", agentName: "pa", exitCode: 0, duration: 5000 });
    await flush();
    expect(itR.channel.sent[0]?.title).toBe("✅ pa ha finito «Controlla la stampante»");
    expect(itR.channel.sent[0]?.body).toBe("Ci ha messo 5 s.");
  });

  it("a failing name lookup still sends, with the generic words", async () => {
    const { emitter, router, channel } = routerWith({ language: "en" });
    router.setNameResolver(async () => { throw new Error("db down"); });
    emitter.emit("agent:finished", { taskId: "t-9f3k", agentName: "pa", exitCode: 0, duration: 5000 });
    await flush();
    expect(channel.sent[0]?.title).toBe("✅ pa finished a task");
  });

  it("a rule's own template is kept as written, whatever the language", async () => {
    const { emitter, channel } = routerWith({ language: "it" }, "{{agentName}} exited {{exitCode}}");
    emitter.emit("agent:finished", { taskId: "t", agentName: "pa", exitCode: 0, duration: 1 });
    await flush();
    expect(channel.sent[0]?.title).toBe("pa exited 0");
    expect(channel.sent[0]?.body).toBe("pa exited 0");
  });
});
