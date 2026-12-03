/**
 * The MCP computer card (widgets/computer-card/view.ts) rendered in a DOM from the server's card
 * (src/server/mcp-computer-card.ts): the live view, who holds the desktop, the agents waiting for a
 * person, Take control / Give back with a note, the link to the live view; the text form.
 */
import { describe, expect, it, vi } from "vitest";
import { renderView } from "../../widgets/computer-card/view";
import { buildComputerCard, cardDisk, computerCardText } from "../../src/server/mcp-computer-card";

const key = { createdAt: 1, seq: 1 };
const request = {
  id: "tko_1", agent: "sitoinchat", reason: "LinkedIn asks for a 2FA code", url: "https://linkedin.com/checkpoint", whatToDo: "Sign in",
  status: "pending", createdAt: "2026-11-26T10:00:00Z", expiresAt: "2026-11-26T10:30:00Z",
};
const env = (card: unknown, extra: Record<string, unknown> = {}) => ({ card: card as never, locale: "en", full: false, canFullscreen: true, busy: false, superseded: false, ...extra });

describe("the computer card (MCP App)", () => {
  it("an agent waiting: the request, Take control, the live view link", () => {
    const card = buildComputerCard({
      computer: { id: "nina", name: "Nina", kind: "daytona", status: "running" }, desktop: { state: "running" },
      control: { holder: "agent", requests: [request, { ...request, id: "tko_0", status: "released", note: "done" }] }, key, link: "https://polpo.test/computers/nina?live=1",
    });
    const root = document.createElement("div");
    const onTake = vi.fn();
    const onLink = vi.fn();
    renderView(root, env(card, { onTake, onLink }));
    expect(root.querySelector('[data-request="tko_1"]')!.textContent).toMatch(/sitoinchat: LinkedIn asks for a 2FA code.*Page: https:\/\/linkedin.com\/checkpoint.*To do: Sign in/);
    // the closed one only full screen
    expect(root.querySelector('[data-request="tko_0"]')).toBeNull();
    (root.querySelector('[data-action="take"]') as HTMLButtonElement).click();
    expect(onTake).toHaveBeenCalled();
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the live view")!.click();
    expect(onLink).toHaveBeenCalledWith("https://polpo.test/computers/nina?live=1");
    expect(computerCardText(card)).toMatch(/Waiting for a person:\n- sitoinchat: LinkedIn asks for a 2FA code/);
  });

  it("the level of each request and its countdown; a parked one says its task is paused", () => {
    const soon = new Date(Date.now() + 12 * 60_000 - 1000).toISOString();
    const card = buildComputerCard({
      computer: { id: "nina", name: "Nina", kind: "daytona", status: "running" }, desktop: { state: "running" },
      control: { holder: "agent", requests: [
        { ...request, id: "tko_h", level: "hard", taskId: "t1", expiresAt: soon },
        { ...request, id: "tko_s", expiresAt: soon },
        { ...request, id: "tko_p", level: "hard", taskId: "t2", parkedAt: "2026-11-26T10:30:00Z" },
      ] }, key,
    });
    const root = document.createElement("div");
    renderView(root, env(card));
    const hard = root.querySelector('[data-request="tko_h"]')!;
    expect(hard.querySelector("[data-level]")!.textContent).toBe("Blocking");
    expect(hard.querySelector("[data-countdown]")!.textContent).toMatch(/\(12 min left\), then its task pauses until you do it/);
    const soft = root.querySelector('[data-request="tko_s"]')!;
    expect(soft.querySelector("[data-level]")!.textContent).toBe("Optional");
    expect(soft.querySelector("[data-countdown]")!.textContent).toMatch(/then the agent goes on without it/);
    const parked = root.querySelector('[data-request="tko_p"]')!;
    expect(parked.querySelector("[data-parked]")!.textContent).toMatch(/its task is paused until you take control/);
    expect(parked.querySelector("[data-countdown]")).toBeNull();
    const text = computerCardText(card);
    expect(text).toMatch(/blocking · waits until .*12 min left.*its task pauses/);
    expect(text).toMatch(/optional · waits until/);
    expect(text).toMatch(/blocking · nobody took over in time: its task is paused/);
    renderView(root, env(card, { locale: "it" }));
    expect(root.querySelector('[data-request="tko_h"] [data-level]')!.textContent).toBe("Bloccante");
  });

  it("a broken computer: why and since when, Recreate from image asks first in the card; the text says how to recover", () => {
    const card = buildComputerCard({
      computer: { id: "ms-nina-01", name: "Nina", kind: "daytona", status: "error", broken: { at: "2026-12-02T10:00:00Z", reason: "the saved sandbox state failed its integrity check and cannot be restored", snapshotName: "polpo-computer-x" } },
      desktop: { state: "machine-off" }, control: { holder: "agent", requests: [] }, key,
    });
    expect(card.broken).toEqual({ at: "2026-12-02T10:00:00Z", reason: "the saved sandbox state failed its integrity check and cannot be restored", snapshotName: "polpo-computer-x" });
    const root = document.createElement("div");
    const onRecover = vi.fn();
    renderView(root, env(card, { onRecover }));
    const section = root.querySelector('[data-broken="true"]')!;
    expect(section.textContent).toMatch(/Broken: its machine cannot start.*integrity check.*its tasks are paused until it is recovered/);
    (section.querySelector('[data-action="recover"]') as HTMLButtonElement).click();
    expect(onRecover).toHaveBeenCalled();
    const onRecoverConfirm = vi.fn();
    renderView(root, env(card, { confirmRecover: true, onRecoverConfirm }));
    expect(root.querySelector('[data-broken="true"]')!.textContent).toMatch(/local disk .* and its memory state are lost\. Its volumes and settings are kept/);
    (root.querySelector('[data-action="recover-confirm"]') as HTMLButtonElement).click();
    expect(onRecoverConfirm).toHaveBeenCalled();
    expect(computerCardText(card)).toMatch(/Broken since 2026-12-02T10:00:00Z: the saved sandbox state failed its integrity check.*polpo_computer_control action recover/);
    // Italian
    renderView(root, env(card, { locale: "it" }));
    expect(root.querySelector('[data-action="recover"]')!.textContent).toBe("Ricrea dall'immagine");
  });

  it("a person holding it: Give back with a note; Italian strings", () => {
    const card = buildComputerCard({
      computer: { id: "nina", name: "Nina", kind: "daytona", status: "running" }, desktop: { state: "running" },
      control: { holder: "person", person: "ale@x.it", since: "2026-11-26T10:01:00Z", requests: [{ ...request, status: "in_control", takenBy: "ale@x.it" }] }, key,
    });
    const root = document.createElement("div");
    const onGive = vi.fn();
    renderView(root, env(card, { onGive, locale: "it" }));
    expect(root.querySelector('[data-holder="person"]')!.textContent).toMatch(/ale@x.it ha il controllo/);
    const note = root.querySelector("input")! as HTMLInputElement;
    note.value = "Fatto";
    (root.querySelector('[data-action="give"]') as HTMLButtonElement).click();
    expect(onGive).toHaveBeenCalledWith("Fatto");
    expect(computerCardText(card)).toMatch(/ale@x.it has control/);
  });

  it("disk: true — usage bar, biggest directories, Clean temporary files asks first", () => {
    const GB = 1024 ** 3;
    const disk = cardDisk({
      computerId: "nina", remoteId: "m-1", at: "2026-12-01T07:00:00Z",
      filesystems: [{ path: "/", filesystem: "overlay", mount: "/", sizeBytes: 10 * GB, usedBytes: 10 * GB, availBytes: 0, usedPercent: 100 }],
      top: [{ path: "/home/daytona/.cache", bytes: 3 * GB }], deletedOpen: [{ pid: 9, command: "chrome", path: "/tmp/x", bytes: GB }],
      polpoTemp: [], reclaimable: { "polpo-temp": { files: 2, bytes: GB }, "browser-cache": { files: 9, bytes: 2 * GB }, "apt-cache": { files: 0, bytes: 0 }, "tmp-older-than-1d": { files: 0, bytes: 0 } },
    });
    const card = buildComputerCard({ computer: { id: "nina", name: "Nina", kind: "daytona", status: "running" }, desktop: { state: "stopped" }, control: { holder: "agent" }, key, disk });
    const root = document.createElement("div");
    const onClean = vi.fn();
    renderView(root, env(card, { locale: "it", onClean }));
    const section = root.querySelector('[data-disk="ok"]')!;
    expect(section.querySelector("[data-used]")!.textContent).toBe("100% usato · 0 MB liberi su 10.0 GB");
    expect(section.querySelector(".bar-fill")!.className).toContain("bar-over");
    expect(section.textContent).toContain("/home/daytona/.cache");
    (section.querySelector('[data-action="clean"]') as HTMLButtonElement).click();
    expect(onClean).toHaveBeenCalled();
    expect(section.querySelector('[data-action="clean"]')!.textContent).toBe("Pulisci file temporanei (3.0 GB)");
    // confirming: what goes, and that profiles stay
    const onCleanConfirm = vi.fn();
    renderView(root, env(card, { locale: "it", confirmClean: true, onCleanConfirm }));
    expect(root.querySelector('[data-disk="ok"]')!.textContent).toMatch(/Rimuovere polpo-temp \(1\.0 GB\), browser-cache \(2\.0 GB\)\? Profili del browser e accessi restano/);
    (root.querySelector('[data-action="clean-confirm"]') as HTMLButtonElement).click();
    expect(onCleanConfirm).toHaveBeenCalled();
    expect(computerCardText(card)).toMatch(/Disk \/: 100% used, 0 MB free of 10\.0 GB\.[\s\S]*polpo_computer_disk_clean\): polpo-temp 1\.0 GB, browser-cache 2\.0 GB/);
    // a stopped machine: why there is no report
    const off = buildComputerCard({ computer: { id: "nina", name: "Nina", kind: "daytona", status: "stopped" }, desktop: { state: "machine-off" }, control: { holder: "agent" }, key, disk: cardDisk(undefined, "Computer \"nina\" is not running (stopped)") });
    renderView(root, env(off));
    expect(root.querySelector('[data-disk="error"]')!.textContent).toContain("is not running");
  });
});
