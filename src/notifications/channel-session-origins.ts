/**
 * Where a channel conversation lives (WhatsApp, Telegram, Slack…): the chat a session's turns come
 * from and go back to. An approval answered later (docs/autonomy.md §4) goes on in that chat: the
 * agent's next reply is sent there, not only kept in the session.
 *
 * One small JSON file per gateway (`.polpo/channel-sessions/<type>-<key>.json`), so it survives
 * restarts; the newest conversations only.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_SESSIONS = 300;

export interface ChannelSessionOrigin<M> {
  /** The inbound message the conversation's last turn came from, without its text and files. */
  msg: M;
  agent?: string;
  at: string;
}

export class ChannelSessionOrigins<M> {
  private cache?: Record<string, ChannelSessionOrigin<M>>;

  constructor(private readonly file: string) {}

  static fileFor(polpoDir: string, gatewayId: string): string {
    return join(polpoDir, "channel-sessions", `${gatewayId.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
  }

  private load(): Record<string, ChannelSessionOrigin<M>> {
    if (this.cache) return this.cache;
    try { this.cache = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, ChannelSessionOrigin<M>>; } catch { this.cache = {}; }
    return this.cache;
  }

  get(sessionId: string): ChannelSessionOrigin<M> | undefined {
    return this.load()[sessionId];
  }

  remember(sessionId: string, msg: M, agent: string | undefined): void {
    const all = this.load();
    delete all[sessionId];
    all[sessionId] = { msg, ...(agent ? { agent } : {}), at: new Date().toISOString() };
    const ids = Object.keys(all);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_SESSIONS))) delete all[id];
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* kept in memory: an approval after a restart goes on in the web chat only */ }
  }
}
