/**
 * The chat list says where each conversation comes from: `channel` on the sessions list (from
 * the peer → session mapping, or a channel group's scope), both peer stores listing their
 * mappings, and the MCP list filtering by it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { createSqliteStores, migrateSqlite } from "@polpo-ai/drizzle";
import { chatRoutes, channelOfScope } from "@polpo-ai/server";
import { FilePeerStore } from "../core/peer-store.js";

type AnyDeps<F extends (...args: any) => any> = Parameters<F>[0];
const json = async (res: Response) => (await res.json()) as any;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("chat sessions: channel", () => {
  it("adds the channel of each channel conversation, web chats have none", async () => {
    const sessions = [
      { id: "s1", title: "From Telegram", createdAt: "2026-12-19T10:00:00Z", updatedAt: "2026-12-19T10:00:00Z", messageCount: 2 },
      { id: "s2", title: "Web", createdAt: "2026-12-19T09:00:00Z", updatedAt: "2026-12-19T09:00:00Z", messageCount: 2 },
      { id: "s3", title: "Slack room", createdAt: "2026-12-19T08:00:00Z", updatedAt: "2026-12-19T08:00:00Z", messageCount: 2, scope: "slack:C123" },
      { id: "s4", title: "Checks", createdAt: "2026-12-19T07:00:00Z", updatedAt: "2026-12-19T07:00:00Z", messageCount: 2, scope: "check-runs:s2" },
    ];
    const sessionStore = { listSessions: async () => sessions };
    const app = chatRoutes((() => ({
      sessionStore,
      sessionChannels: async () => new Map([["s1", "telegram"]]),
    })) as unknown as AnyDeps<typeof chatRoutes>);
    const { data } = await json(await app.request("/sessions"));
    const byId = Object.fromEntries(data.sessions.map((s: any) => [s.id, s.channel]));
    expect(byId).toEqual({ s1: "telegram", s2: undefined, s3: "slack", s4: undefined });

    // a failing lookup leaves the list as it was
    const broken = chatRoutes((() => ({ sessionStore, sessionChannels: async () => { throw new Error("x"); } })) as unknown as AnyDeps<typeof chatRoutes>);
    expect((await json(await broken.request("/sessions"))).data.sessions).toHaveLength(4);
  });

  it("knows a channel scope from other scopes", () => {
    expect(channelOfScope("telegram:group:-100")).toBe("telegram");
    expect(channelOfScope("whatsapp-business:sic:39333")).toBe("whatsapp-business");
    expect(channelOfScope("check-runs:abc")).toBeUndefined();
    expect(channelOfScope("endpoint:x:y")).toBeUndefined();
    expect(channelOfScope(undefined)).toBeUndefined();
  });

  it("both peer stores list their peer → session mappings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "polpo-peers-"));
    dirs.push(dir);
    const file = new FilePeerStore(dir);
    await file.setSessionId("telegram:7#agent:casa", "s1");
    await file.setSessionId("whatsapp:39333", "s2");
    expect(await file.listSessionMappings()).toEqual([
      { peerId: "telegram:7#agent:casa", sessionId: "s1" },
      { peerId: "whatsapp:39333", sessionId: "s2" },
    ]);

    const sqlite = new Database(":memory:");
    const db = drizzle(sqlite);
    migrateSqlite(db as any);
    const peers = createSqliteStores(db as any).peerStore;
    await peers.setSessionId("slack:U1", "s9");
    expect(await peers.listSessionMappings!()).toEqual([{ peerId: "slack:U1", sessionId: "s9" }]);
    sqlite.close();
  });
});
