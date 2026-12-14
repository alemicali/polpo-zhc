/**
 * Reactive views of endpoint runs (docs/agent-endpoints.md → Watching).
 *
 * A watcher subscribes to a view — one run, or the runs of a user's conversation — and gets its
 * whole state once (`snapshot`, with a version), then only what changed (`patch`: RFC 6902 JSON
 * Patch operations from one version to the next). A watcher that missed a version (it reconnects
 * with Last-Event-ID, or a patch was dropped) gets a new snapshot: the client never rebuilds state
 * from events, it applies what it is sent.
 */

export type JsonPatchOp =
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: unknown };

const pointer = (seg: string | number): string => String(seg).replace(/~/g, "~0").replace(/\//g, "~1");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * The operations that turn `from` into `to`. Objects are walked key by key; an array that only
 * grew (steps, files, runs appended) gets `add …/-` per new item, one whose items changed in place
 * (a step from running to done) per changed item; anything else is replaced whole. A string that
 * only grew (the reply being written) is replaced too: patches stay valid JSON Patch, and the
 * text is small next to a reconnect.
 */
export function diff(from: unknown, to: unknown, path = ""): JsonPatchOp[] {
  if (same(from, to)) return [];
  if (isObject(from) && isObject(to)) {
    const ops: JsonPatchOp[] = [];
    for (const k of Object.keys(from)) if (!(k in to) || to[k] === undefined) {
      if (from[k] !== undefined) ops.push({ op: "remove", path: `${path}/${pointer(k)}` });
    }
    for (const [k, v] of Object.entries(to)) {
      if (v === undefined) continue;
      const p = `${path}/${pointer(k)}`;
      if (!(k in from) || from[k] === undefined) ops.push({ op: "add", path: p, value: v });
      else ops.push(...diff(from[k], v, p));
    }
    return ops;
  }
  if (Array.isArray(from) && Array.isArray(to) && path !== "") {
    if (to.length >= from.length) {
      const changed = from.map((v, i) => (same(v, to[i]) ? -1 : i)).filter((i) => i >= 0);
      // a few items changed in place: patch them; many: replace the array
      if (changed.length <= 3) {
        return [
          ...changed.flatMap((i) => diff(from[i], to[i], `${path}/${i}`)),
          ...to.slice(from.length).map((value) => ({ op: "add" as const, path: `${path}/-`, value })),
        ];
      }
    }
  }
  return [{ op: "replace", path: path || "", value: to }];
}

/** Apply operations (what the client SDK does; used by the tests). */
export function applyPatch<T>(doc: T, ops: JsonPatchOp[]): T {
  let root: any = structuredClone(doc);
  for (const op of ops) {
    if (op.path === "") { root = op.op === "remove" ? undefined : structuredClone((op as { value: unknown }).value); continue; }
    const segs = op.path.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
    let parent = root;
    for (const s of segs.slice(0, -1)) parent = parent[Array.isArray(parent) ? Number(s) : s];
    const last = segs[segs.length - 1]!;
    if (Array.isArray(parent)) {
      if (op.op === "add") { if (last === "-") parent.push(structuredClone(op.value)); else parent.splice(Number(last), 0, structuredClone(op.value)); }
      else if (op.op === "remove") parent.splice(Number(last), 1);
      else parent[Number(last)] = structuredClone(op.value);
    } else if (op.op === "remove") delete parent[last];
    else parent[last] = structuredClone(op.value);
  }
  return root as T;
}

export type LiveMessage =
  | { type: "snapshot"; version: number; data: unknown }
  | { type: "patch"; version: number; base: number; ops: JsonPatchOp[] }
  | { type: "end"; version: number };

/**
 * One watched view: its latest state and version, and its watchers. `update()` with a new state
 * sends each watcher the patch from the version it has; `end()` closes them all.
 */
export class LiveView {
  private state: unknown;
  private version = 0;
  private readonly watchers = new Set<(m: LiveMessage) => void>();
  ended = false;

  constructor(initial: unknown, version = 1) {
    this.state = structuredClone(initial);
    this.version = version;
  }

  get current(): { version: number; data: unknown } { return { version: this.version, data: this.state }; }
  get size(): number { return this.watchers.size; }

  /** A new watcher: a snapshot now, unless it already has this version (a reconnect). */
  watch(send: (m: LiveMessage) => void, haveVersion?: number): () => void {
    if (haveVersion !== this.version) send({ type: "snapshot", version: this.version, data: this.state });
    if (this.ended) { send({ type: "end", version: this.version }); return () => {}; }
    this.watchers.add(send);
    return () => { this.watchers.delete(send); };
  }

  update(next: unknown, version?: number): void {
    const ops = diff(this.state, next);
    if (!ops.length) return;
    const base = this.version;
    this.version = version ?? this.version + 1;
    this.state = structuredClone(next);
    const msg: LiveMessage = { type: "patch", version: this.version, base, ops };
    for (const w of [...this.watchers]) { try { w(msg); } catch { this.watchers.delete(w); } }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const msg: LiveMessage = { type: "end", version: this.version };
    for (const w of [...this.watchers]) { try { w(msg); } catch { /* gone */ } }
    this.watchers.clear();
  }
}

/** Views by key, dropped when nobody watches and the view is over (or idle). */
export class LiveHub {
  private readonly views = new Map<string, LiveView>();

  get(key: string): LiveView | undefined { return this.views.get(key); }

  open(key: string, initial: () => { data: unknown; version?: number }): LiveView {
    let v = this.views.get(key);
    if (!v) {
      const s = initial();
      v = new LiveView(s.data, s.version ?? 1);
      this.views.set(key, v);
    }
    return v;
  }

  /** Push a new state to a view if anyone watches it (nothing is kept for views nobody watches). */
  publish(key: string, data: unknown, version?: number): void {
    this.views.get(key)?.update(data, version);
  }

  end(key: string): void {
    const v = this.views.get(key);
    if (!v) return;
    v.end();
    this.views.delete(key);
  }

  /** Forget views without watchers. */
  sweep(): void {
    for (const [k, v] of this.views) if (v.size === 0) this.views.delete(k);
  }

  keys(): string[] { return [...this.views.keys()]; }
}
