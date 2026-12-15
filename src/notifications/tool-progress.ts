/**
 * Progress lines for messaging channels: what the agent is doing while a turn runs
 * ("🔎 Searching the web: …", "🌐 Opening example.com…"), like a chat app's live activity.
 * Channels cannot edit or stream a message, so each line is a short message of its own:
 * only tools worth telling, throttled, and never the same line twice in a row.
 */

export type ProgressLanguage = "it" | "en";

interface ProgressKind { emoji: string; it: string; en: string; withDetail?: { it: string; en: string } }

const KINDS: Array<[RegExp, ProgressKind]> = [
  [/^(search_web|web_search|search_find_similar|search)$/, { emoji: "🔎", it: "Cerco sul web…", en: "Searching the web…", withDetail: { it: "Cerco sul web: «{d}»…", en: "Searching the web: “{d}”…" } }],
  [/^(http_fetch|web_fetch|fetch_url|fetch)$/, { emoji: "🌐", it: "Leggo una pagina…", en: "Reading a page…", withDetail: { it: "Leggo {d}…", en: "Reading {d}…" } }],
  [/^browser_(navigate|back|forward|reload|tabs)$/, { emoji: "🧭", it: "Navigo nel browser…", en: "Browsing…", withDetail: { it: "Apro {d} nel browser…", en: "Opening {d} in the browser…" } }],
  [/^browser_(click|type|fill|select|press|hover|scroll|autofill)$/, { emoji: "🖱️", it: "Uso il browser…", en: "Using the browser…" }],
  [/^browser_(snapshot|screenshot|get|eval|wait)$/, { emoji: "👀", it: "Guardo la pagina…", en: "Looking at the page…" }],
  [/^(computer_|polpo_computer_)/, { emoji: "🖥️", it: "Lavoro sul computer…", en: "Working on the computer…" }],
  [/^http_download$/, { emoji: "⬇️", it: "Scarico un file…", en: "Downloading a file…", withDetail: { it: "Scarico da {d}…", en: "Downloading from {d}…" } }],
  [/^image_(generate|edit)$/, { emoji: "🎨", it: "Preparo un'immagine…", en: "Making an image…" }],
  [/^image_analyze$/, { emoji: "🖼️", it: "Guardo l'immagine…", en: "Looking at the image…" }],
  [/^audio_speak$/, { emoji: "🎙️", it: "Preparo un audio…", en: "Recording audio…" }],
  [/^audio_transcribe$/, { emoji: "🎧", it: "Ascolto l'audio…", en: "Listening…" }],
  [/^email_(send|draft)$/, { emoji: "✉️", it: "Scrivo un'email…", en: "Writing an email…" }],
  [/^email_/, { emoji: "📬", it: "Controllo la posta…", en: "Checking the mail…" }],
  [/^(read|glob|grep|file_read|polpo_file_read|polpo_files_search)$/, { emoji: "📄", it: "Leggo i file…", en: "Reading files…", withDetail: { it: "Leggo {d}…", en: "Reading {d}…" } }],
  [/^(write|edit|file_write|polpo_file_write)$/, { emoji: "✍️", it: "Scrivo un file…", en: "Writing a file…", withDetail: { it: "Scrivo {d}…", en: "Writing {d}…" } }],
  [/^(bash|exec|shell|run_command)$/, { emoji: "⚙️", it: "Eseguo un comando…", en: "Running a command…" }],
  [/^(data_query|data_sql|polpo_data_)/, { emoji: "📊", it: "Consulto i dati…", en: "Looking at the data…" }],
  [/^(create_task|create_mission|run_playbook|polpo_task_create|polpo_mission_)/, { emoji: "🗂️", it: "Organizzo il lavoro…", en: "Setting up the work…" }],
];

/** The line for one tool call, or undefined for a tool not worth telling (memory, titles, internal steps). */
export function toolProgressLine(name: string, detail: string | undefined, lang: ProgressLanguage): string | undefined {
  const kind = KINDS.find(([re]) => re.test(name))?.[1];
  if (!kind) return undefined;
  const d = detail?.replace(/\s+/g, " ").trim().slice(0, 60);
  const text = d && kind.withDetail ? kind.withDetail[lang].replace("{d}", d) : kind[lang];
  return `${kind.emoji} ${text}`;
}

/** A status line of a task (endpoint in task mode): kept short, with a neutral marker. */
export function statusProgressLine(label: string): string | undefined {
  const t = label.replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return `⏳ ${t.length > 120 ? `${t.slice(0, 117)}…` : t}`;
}

/** Italian or English, from the person's own words (the channel's replies follow them). */
export function progressLanguage(text: string): ProgressLanguage {
  return /\b(ciao|grazie|sono|per|che|non|come|cosa|vorrei|puoi|mi|il|la|di|un|una|buongiorno|buonasera)\b/i.test(text) ? "it" : "en";
}

/**
 * Sends progress lines for one turn: at most one every `minGapMs`, at most `max` per turn,
 * no line repeated back to back. Lines that come too soon are dropped, not queued
 * (a late "searching…" after the answer would mislead).
 */
export function progressSender(send: (line: string) => Promise<void>, opts: { minGapMs?: number; max?: number; now?: () => number } = {}) {
  const minGap = opts.minGapMs ?? 6_000;
  const max = opts.max ?? 6;
  const now = opts.now ?? Date.now;
  let last = "";
  let lastAt = -Infinity;
  let sent = 0;
  let closed = false;
  return {
    push(line: string | undefined) {
      if (closed || !line || line === last || sent >= max) return;
      const t = now();
      if (t - lastAt < minGap) return;
      last = line; lastAt = t; sent += 1;
      void send(line).catch(() => undefined);
    },
    /** The turn is over: later lines are ignored. */
    close() { closed = true; },
  };
}
