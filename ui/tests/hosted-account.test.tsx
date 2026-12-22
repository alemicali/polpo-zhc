import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

vi.mock("@polpo-ai/react", () => ({ useMcpServer: () => ({ server: null, refetch: vi.fn(), startOAuth: vi.fn(), disconnectAccount: vi.fn() }) }));

import { HostedAccount } from "../src/components/connectors/hosted-account";

const base = { connected: true, clientReady: true, refreshTokenSecret: "refresh_token", scopes: ["shops_r", "shops_w"], connectedAt: "2026-12-21T10:00:00Z" };

test("a connected account that lacks permissions this version needs: says to reconnect it", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const warning = () => container.querySelector('[data-testid="hosted-account-missing-scopes"]')?.textContent;
  act(() => root.render(<HostedAccount serverId="etsy" provider="Etsy" account={{ ...base, missingScopes: ["shops_w"] }} />));
  expect(warning()).toMatch(/new permissions from Etsy \(shops_w\): reconnect/);
  act(() => root.render(<HostedAccount serverId="etsy" provider="Etsy" account={base} />));
  expect(warning()).toBeUndefined();
  act(() => root.unmount());
});
