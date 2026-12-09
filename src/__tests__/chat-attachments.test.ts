import { describe, test, expect } from "vitest";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveChatUserMessage, resolveChatAttachmentReferences } from "../server/chat-attachments.js";
import { FileAttachmentStore } from "../stores/file-attachment-store.js";
import { chatRoutes, attachmentRoutes } from "@polpo-ai/server";
import { NodeFileSystem } from "../adapters/node-filesystem.js";

describe("chat attachment contract", () => {
  test("model file references resolve from the project root, independently of tool cwd", () => {
    expect(resolveChatAttachmentReferences("Read [file: workspace/attachments/chat-id/file-id.txt]", "/data/lumea"))
      .toBe(`Read [file: ${join("/data/lumea", "workspace/attachments/chat-id/file-id.txt")}]`);
    expect(resolveChatAttachmentReferences("[file: workspace/attachments/../private.txt]", "/data/lumea"))
      .toBe("[file: workspace/attachments/../private.txt]");
  });
  test("photo-only and document messages survive history reload with byte-exact downloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "polpo-attachments-test-"));
    try {
      await mkdir(join(dir, ".polpo"));
      const store = new FileAttachmentStore(join(dir, ".polpo"));
      const messages: any[] = [];
      const sessions: any = { addMessage: async (sid: string, role: string, content: string) => {
        const m = { id: `message-${messages.length}`, role, content, ts: new Date().toISOString() }; messages.push(m); return m;
      }, getMessages: async () => messages, getSession: async (id: string) => ({ id }) };
      const bytes = Buffer.from([0, 1, 2, 128, 255]);
      const content: any = [{ type: "image_url", image_url: { url: `data:image/png;base64,${bytes.toString("base64")}` } },
        { type: "file", file: { filename: "report.pdf", file_data: `data:application/pdf;base64,${bytes.toString("base64")}` } }];
      const first = await saveChatUserMessage(sessions, store, dir, "session-test", content);
      const second = await saveChatUserMessage(sessions, store, dir, "session-test", content);
      expect(first.content).toBe("");
      expect(first.attachments).toHaveLength(2);
      expect(first.attachments[0].path).not.toBe(second.attachments[0].path);
      expect(first.modelContent[0].type).toBe("image_url");
      expect(first.modelContent[1]).toEqual({ type: "text", text: `[file: ${first.attachments[1].path}]` });
      const history = chatRoutes(() => ({ sessionStore: sessions, attachmentStore: store }));
      const response = await history.request('/sessions/session-test/messages');
      const data = await response.json() as any;
      expect(data.data.messages[0].attachments).toHaveLength(2);
      expect(JSON.stringify(data)).not.toContain('base64');
      const download = attachmentRoutes(() => ({ attachmentStore: new FileAttachmentStore(join(dir, '.polpo')), workDir: dir, fs: new NodeFileSystem() }));
      for (const a of first.attachments) {
        expect(await readFile(join(dir, a.path))).toEqual(bytes);
        const res = await download.request(`/${a.id}/download`);
        expect(res.status).toBe(200);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
      }
      await expect(saveChatUserMessage(sessions, store, dir, '../escape', content)).rejects.toThrow('Invalid');
      await expect(saveChatUserMessage(sessions, store, dir, 'session-test', [{ type: 'image_url', image_url: { url: 'https://localhost/private' } }])).rejects.toThrow('base64');
      await expect(saveChatUserMessage(sessions, store, dir, 'session-test', [{ type: 'file', file: { filename: 'bad.txt', file_data: 'data:text/plain;base64,!' } }])).rejects.toThrow();
      expect(messages).toHaveLength(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("deleting a chat with files=1 removes its attachments (not a file another chat uses) and its images; without it they stay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "polpo-attachments-del-"));
    try {
      await mkdir(join(dir, ".polpo"));
      const store = new FileAttachmentStore(join(dir, ".polpo"));
      const live = new Set(["chat-a", "chat-b", "chat-c"]);
      const sessions: any = {
        addMessage: async (_sid: string, role: string, content: string) => ({ id: `m-${Math.random()}`, role, content, ts: new Date().toISOString() }),
        deleteSession: async (id: string) => live.delete(id),
      };
      const png: any = [{ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}` } }];
      const a = await saveChatUserMessage(sessions, store, dir, "chat-a", png);
      const c = await saveChatUserMessage(sessions, store, dir, "chat-c", png);
      // chat-b points at chat-a's file too (a branch's copy)
      await store.save({ ...(await store.getBySession("chat-a"))[0]!, id: "shared-copy", sessionId: "chat-b" });
      const removedMedia: string[] = [];
      const removed: string[] = [];
      const routes = chatRoutes(() => ({
        sessionStore: sessions, attachmentStore: store,
        removeAttachmentFile: async (p: string) => { removed.push(p); await rm(join(dir, p), { force: true }); },
        removeSessionMedia: async (sid: string) => { removedMedia.push(sid); return 2; },
      }));
      const res = await routes.request("/sessions/chat-a?files=1", { method: "DELETE" });
      expect(await res.json()).toEqual({ ok: true, data: { deleted: true, attachments: 1, media: 2 } });
      expect(await store.getBySession("chat-a")).toEqual([]);
      expect(removed).toEqual([]); // chat-b still uses the file
      expect(await readFile(join(dir, a.attachments[0].path))).toBeTruthy();
      expect(removedMedia).toEqual(["chat-a"]);
      // the last chat using it: the file goes
      expect(await (await routes.request("/sessions/chat-b?files=1", { method: "DELETE" })).json()).toMatchObject({ data: { attachments: 1 } });
      expect(removed).toEqual([a.attachments[0].path]);
      // without files: the attachments and images stay
      expect(await (await routes.request("/sessions/chat-c", { method: "DELETE" })).json()).toEqual({ ok: true, data: { deleted: true } });
      expect(await store.getBySession("chat-c")).toHaveLength(1);
      expect(await readFile(join(dir, c.attachments[0].path))).toBeTruthy();
      expect(removedMedia).toEqual(["chat-a", "chat-b"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("an audio file (a Telegram .ogg export) is saved and its words join the message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "polpo-attachments-test-"));
    try {
      await mkdir(join(dir, ".polpo"));
      const store = new FileAttachmentStore(join(dir, ".polpo"));
      const messages: any[] = [];
      const sessions: any = { addMessage: async (_sid: string, role: string, content: string) => {
        const m = { id: `message-${messages.length}`, role, content, ts: new Date().toISOString() }; messages.push(m); return m;
      } };
      const bytes = Buffer.from("OggS-fake-audio");
      const heard: string[] = [];
      const saved = await saveChatUserMessage(sessions, store, dir, "session-audio", [
        { type: "text", text: "ascolta" },
        // browsers report .ogg as audio/ogg, video/ogg or nothing (application/octet-stream)
        { type: "file", file: { filename: "audio_2026-11-03_05-18-45.ogg", file_data: `data:video/ogg;base64,${bytes.toString("base64")}` } },
      ] as any, { transcribe: async (audio, filename) => { heard.push(`${filename}:${audio.toString()}`); return " ci vediamo alle 5 "; } });
      expect(heard).toEqual(["audio_2026-11-03_05-18-45.ogg:OggS-fake-audio"]);
      expect(messages[0].content).toBe('[audio audio_2026-11-03_05-18-45.ogg, transcribed: "ci vediamo alle 5"]\nascolta');
      expect(saved.attachments[0]).toMatchObject({ filename: "audio_2026-11-03_05-18-45.ogg", mimeType: "video/ogg" });
      expect(saved.attachments[0].path).toMatch(/\.ogg$/);
      expect(await readFile(join(dir, saved.attachments[0].path))).toEqual(bytes);
      expect(saved.modelContent[0]).toEqual({ type: "text", text: '[audio audio_2026-11-03_05-18-45.ogg, transcribed: "ci vediamo alle 5"]' });
      // no speech key: kept as a file, nothing added
      const quiet = await saveChatUserMessage(sessions, store, dir, "session-audio", [
        { type: "file", file: { filename: "note.ogg", file_data: `data:audio/ogg;base64,${bytes.toString("base64")}` } },
      ] as any, { transcribe: async () => null });
      expect(messages[1].content).toBe("");
      expect(quiet.modelContent).toEqual([{ type: "text", text: `[file: ${quiet.attachments[0].path}]` }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
