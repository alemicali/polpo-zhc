/**
 * The MCP native iOS push card (widgets/apns-card/view.ts) rendered in a DOM from the server's card
 * (src/server/mcp-apns-card.ts): configured or missing settings, ids, devices by environment, Live
 * Activities, the Expo app, and a test push's answer from Apple per device (removed dead tokens).
 */
import { describe, expect, it, vi } from "vitest";
import { renderView } from "../../widgets/apns-card/view";
import { apnsCardText, apnsTestFromOutput, buildApnsCard, type ApnsStatusView } from "../../src/server/mcp-apns-card";

const key = { createdAt: 1, seq: 1 };
const status: ApnsStatusView = {
  configured: true, missing: [], bundleId: "zhc.polpo.ios", expoBundleId: "zhc.polpo.sh", keyId: "ABC123DEFG", teamId: "49RNJ77FL6",
  tokens: 3, active: 2, environments: { sandbox: 1, production: 1 }, liveActivities: { start: 1, update: 2, followedTasks: 1 },
};
const testOutput = {
  sent: 1, failed: 2, removed: 1,
  results: [
    { token: "aaaa…aaaa", device_id: "iphone-15", environment: "production", status: 200, ok: true },
    { token: "bbbb…bbbb", device_id: "iphone-12", environment: "sandbox", status: 410, ok: false, reason: "Unregistered" },
    { token: "cccc…cccc", device_id: "ipad", environment: "production", status: 403, ok: false, reason: "InvalidProviderToken" },
  ],
};
const env = (card: unknown, extra: Record<string, unknown> = {}) => ({ card: card as never, locale: "en", full: false, canFullscreen: true, busy: false, superseded: false, ...extra });

describe("the APNs card (MCP App)", () => {
  it("a configured instance: ids, devices by environment, Live Activities, the Expo app without its SDK", () => {
    const root = document.createElement("div");
    const card = buildApnsCard({ status, expo: { tokens: 2, active: 1, expoSdkAvailable: false }, key, link: "https://polpo.test/config?section=channels" });
    renderView(root, env(card));
    expect(root.querySelector("[data-chip=configured]")).not.toBeNull();
    expect(root.textContent).toContain("zhc.polpo.ios · Expo app zhc.polpo.sh");
    expect(root.textContent).toContain("ABC123DEFG");
    expect(root.textContent).toContain("49RNJ77FL6");
    expect(root.querySelector("[data-kpi=active]")!.textContent).toContain("2 active of 3");
    expect(root.querySelector("[data-kpi=sandbox] .kpi-n")!.textContent).toBe("1");
    expect(root.querySelector("[data-kpi=production] .kpi-n")!.textContent).toBe("1");
    expect(root.querySelector("[data-live]")!.textContent).toBe("2 running on 1 task · 1 push-to-start");
    expect(root.querySelector("[data-expo]")!.textContent).toContain("Expo SDK missing on the server");
    expect(root.querySelector("[data-missing]")).toBeNull();
    expect(root.querySelector("[data-test]")).toBeNull();
    expect((root.querySelector("[data-action=test]") as HTMLButtonElement).disabled).toBe(false);
    expect(apnsCardText(card)).toContain("Native iOS devices: 2 active of 3 (sandbox 1, production 1).");
  });

  it("not configured: what is missing, the setup hint, no test button; Italian strings and actions", () => {
    const root = document.createElement("div");
    const onLink = vi.fn();
    const onRefresh = vi.fn();
    const card = buildApnsCard({ status: { ...status, configured: false, missing: ["APNS_KEY_ID", "APNS_TEAM_ID"], keyId: undefined, teamId: undefined, tokens: 0, active: 0, environments: { sandbox: 0, production: 0 } }, key, link: "https://polpo.test/config?section=channels" });
    renderView(root, env(card, { onLink, onRefresh, locale: "it" }));
    expect(root.querySelector("[data-chip=not-configured]")!.textContent).toBe("Non configurato");
    expect(root.querySelector("[data-missing]")!.textContent).toBe("APNS_KEY_ID, APNS_TEAM_ID");
    expect(root.querySelector("[data-hint=setup]")!.textContent).toContain("APNS_KEY_PATH");
    expect((root.querySelector("[data-action=test]") as HTMLButtonElement).disabled).toBe(true);
    const buttons = [...root.querySelectorAll("button")];
    buttons.find((b) => b.textContent === "Apri nella dashboard")!.click();
    buttons.find((b) => b.textContent === "Rileggi")!.click();
    expect(onLink).toHaveBeenCalledWith("https://polpo.test/config?section=channels");
    expect(onRefresh).toHaveBeenCalled();
    expect(apnsCardText(card)).toContain("APNs: not configured, missing APNS_KEY_ID, APNS_TEAM_ID");
  });

  it("a test push: Apple's answer per device, the dead token removed, a hint per reason; the button sends it", () => {
    const root = document.createElement("div");
    const onTest = vi.fn();
    const test = apnsTestFromOutput(testOutput)!;
    renderView(root, env(buildApnsCard({ status, key }), { test, onTest }));
    expect(root.querySelector("[data-test-summary]")!.textContent).toBe("1 sent · 2 failed · 1 removed");
    expect(root.querySelector("[data-result=iphone-15] [data-status='200']")!.textContent).toBe("Delivered to APNs");
    const dead = root.querySelector("[data-result=iphone-12]")!;
    expect(dead.querySelector("[data-status='410']")!.textContent).toBe("410 Unregistered");
    expect(dead.querySelector("[data-removed]")).not.toBeNull();
    expect(dead.textContent).toContain("bbbb…bbbb");
    expect(dead.querySelector("[data-hint=Unregistered]")!.textContent).toContain("app was removed");
    const key403 = root.querySelector("[data-result=ipad]")!;
    expect(key403.querySelector("[data-removed]")).toBeNull();
    expect(key403.querySelector("[data-hint=InvalidProviderToken]")!.textContent).toContain("APNS_KEY_ID");
    (root.querySelector("[data-action=test]") as HTMLButtonElement).click();
    expect(onTest).toHaveBeenCalled();
    expect(apnsCardText(buildApnsCard({ status, key, test }))).toMatch(/1 sent, 2 failed, 1 dead token removed[\s\S]*iphone-12 \(sandbox, bbbb…bbbb\): 410 Unregistered/);
  });

  it("polpo_apns_test's result before the status loads, a failed test, and what is not a test result", () => {
    const root = document.createElement("div");
    renderView(root, env(undefined, { test: apnsTestFromOutput(testOutput) }));
    expect(root.querySelector("[data-view=apns] [data-result=ipad]")).not.toBeNull();
    renderView(root, env(buildApnsCard({ status, key }), { testError: "APNs is not configured" }));
    expect(root.querySelector("[data-test-error]")!.textContent).toBe("The test push failed: APNs is not configured");
    expect(apnsTestFromOutput({ kind: "apns", sent: 1, failed: 0, results: [] })).toBeUndefined();
    expect(apnsTestFromOutput({ configured: true })).toBeUndefined();
  });
});
