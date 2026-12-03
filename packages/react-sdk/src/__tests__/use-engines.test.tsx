import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useEngineHistory, useEngineResolution, useEngines } from "../hooks/use-engines.js";
import { createMockClient, createMockStore, createWrapper } from "./helpers.js";
import type { EnginesView, PolpoClient, PolpoStore } from "@polpo-ai/sdk";

const view: EnginesView = {
  gateways: [{ id: "cf", kind: "custom", source: "settings", origin: "settings", editable: true, profiles: ["glm"] }],
  profiles: [{ id: "glm", harness: "opencode", gateway: "cf", origin: "settings", editable: true, usage: { agents: ["nina"], missions: [], tasks: [], default: false } }],
  warnings: [],
};

describe("engine hooks", () => {
  let client: PolpoClient;
  let store: PolpoStore;
  let wrapper: React.ComponentType<{ children: React.ReactNode }>;

  beforeEach(() => {
    client = createMockClient({
      getEngines: vi.fn().mockResolvedValue(view),
      createEngineProfile: vi.fn().mockResolvedValue({ profile: { id: "p2", harness: "polpo" }, warnings: [], change: {} }),
      updateGateway: vi.fn().mockResolvedValue({ gateway: { id: "cf" }, warnings: [], change: {} }),
      deleteEngineProfile: vi.fn().mockResolvedValue({ change: {}, warnings: [] }),
      setDefaultEngineProfile: vi.fn().mockResolvedValue({ defaultProfile: "glm" }),
      setEngineProfileEnabled: vi.fn().mockResolvedValue({ profile: { id: "glm", harness: "opencode" }, enabled: true, resumed: ["t1"], usage: { agents: [], missions: [], tasks: [], default: false }, warnings: [] }),
      getEngineHistory: vi.fn().mockResolvedValue([{ kind: "profile", id: "glm", version: 1, at: "x", action: "create" }]),
      resolveEngine: vi.fn().mockResolvedValue({ resolved: { harness: "opencode", profile: "glm", params: {}, trace: [], warnings: [] }, snapshot: {}, profileDriven: true }),
    });
    store = createMockStore();
    wrapper = createWrapper(client, store);
  });

  it("useEngines lists gateways and profiles and saves / deletes, refetching", async () => {
    const { result } = renderHook(() => useEngines(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.engines.profiles[0]!.usage.agents).toEqual(["nina"]);
    await act(async () => { await result.current.saveProfile({ id: "p2", harness: "polpo" }, { create: true }); });
    expect(client.createEngineProfile).toHaveBeenCalledWith({ id: "p2", harness: "polpo" });
    await act(async () => { await result.current.saveGateway({ id: "cf", label: "CF" }); });
    expect(client.updateGateway).toHaveBeenCalledWith("cf", { id: "cf", label: "CF" });
    await act(async () => { await result.current.deleteProfile("p2", { force: true }); });
    expect(client.deleteEngineProfile).toHaveBeenCalledWith("p2", { force: true });
    await act(async () => { await result.current.setDefaultProfile("glm"); });
    expect(client.setDefaultEngineProfile).toHaveBeenCalledWith("glm");
    expect(client.getEngines).toHaveBeenCalledTimes(5);
  });

  it("useEngines turns a profile's safety switch and refetches", async () => {
    const { result } = renderHook(() => useEngines(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    let r: Awaited<ReturnType<typeof result.current.setProfileEnabled>> | undefined;
    await act(async () => { r = await result.current.setProfileEnabled("glm", true); });
    expect(client.setEngineProfileEnabled).toHaveBeenCalledWith("glm", true);
    expect(r!.resumed).toEqual(["t1"]);
    expect(client.getEngines).toHaveBeenCalledTimes(2);
  });

  it("useEngineHistory and useEngineResolution", async () => {
    const h = renderHook(() => useEngineHistory({ kind: "profile", id: "glm" }), { wrapper });
    await waitFor(() => expect(h.result.current.changes).toHaveLength(1));
    expect(client.getEngineHistory).toHaveBeenCalledWith({ kind: "profile", id: "glm" });
    const r = renderHook(() => useEngineResolution({ agent: "nina", run: "glm" }), { wrapper });
    await waitFor(() => expect(r.result.current.resolution?.resolved.profile).toBe("glm"));
    expect(client.resolveEngine).toHaveBeenCalledWith({ agent: "nina", run: "glm" });
  });
});
