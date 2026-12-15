/**
 * Progress lines for messaging channels: what the agent is doing while a turn runs
 * ("🔎 Searching the web: …", "🌐 Opening example.com…"), like a chat app's live activity.
 * Each line is a short message of its own, said a little differently each time: only tools worth
 * telling, throttled, and never the same line twice in a row.
 */

export type ProgressLanguage = "it" | "en";

/**
 * How one kind of tool is told: a few ways of saying it (one is picked each time, so a chat does not
 * read like a log), and with the call's detail (a query, a host, what an image shows) when there is one.
 */
interface ProgressKind { emoji: string; it: string[]; en: string[]; withDetail?: { it: string[]; en: string[] } }

const KINDS: Array<[RegExp, ProgressKind]> = [
  [/^(search_web|web_search|search_find_similar|search)$/, { emoji: "🔎",
    it: ["Cerco sul web…", "Faccio una ricerca…", "Controllo online…"], en: ["Searching the web…", "Looking it up…", "Checking online…"],
    withDetail: { it: ["Cerco sul web: «{d}»…", "Cerco «{d}»…", "Vediamo cosa si trova su «{d}»…"], en: ["Searching the web: “{d}”…", "Looking up “{d}”…", "Seeing what's out there on “{d}”…"] } }],
  [/^(http_fetch|web_fetch|fetch_url|fetch)$/, { emoji: "🌐",
    it: ["Leggo una pagina…", "Do un'occhiata a una pagina…"], en: ["Reading a page…", "Taking a look at a page…"],
    withDetail: { it: ["Leggo {d}…", "Do un'occhiata a {d}…", "Apro {d}…"], en: ["Reading {d}…", "Taking a look at {d}…", "Opening {d}…"] } }],
  [/^browser_(navigate|back|forward|reload|tabs)$/, { emoji: "🧭",
    it: ["Navigo nel browser…", "Giro un po' nel browser…"], en: ["Browsing…", "Clicking around the browser…"],
    withDetail: { it: ["Apro {d} nel browser…", "Vado su {d}…"], en: ["Opening {d} in the browser…", "Heading to {d}…"] } }],
  [/^browser_(click|type|fill|select|press|hover|scroll|autofill)$/, { emoji: "🖱️", it: ["Uso il browser…", "Compilo e clicco…"], en: ["Using the browser…", "Clicking and typing…"] }],
  [/^browser_(snapshot|screenshot|get|eval|wait)$/, { emoji: "👀", it: ["Guardo la pagina…", "Vedo cosa c'è sulla pagina…"], en: ["Looking at the page…", "Seeing what's on the page…"] }],
  [/^(computer_|polpo_computer_)/, { emoji: "🖥️", it: ["Lavoro sul computer…", "Ci penso io dal computer…"], en: ["Working on the computer…", "On it, from the computer…"] }],
  [/^http_download$/, { emoji: "⬇️", it: ["Scarico un file…"], en: ["Downloading a file…"], withDetail: { it: ["Scarico da {d}…"], en: ["Downloading from {d}…"] } }],
  [/^image_(generate|edit)$/, { emoji: "🎨",
    it: ["Preparo un'immagine…", "Ti disegno qualcosa…", "Un attimo, l'immagine arriva…"], en: ["Making an image…", "Drawing something for you…", "One moment, the image is coming…"],
    withDetail: { it: ["Sto disegnando {d}…", "Preparo l'immagine: {d}…", "Ti faccio vedere {d}, un attimo…"], en: ["Drawing {d}…", "Making the image: {d}…", "Showing you {d}, one moment…"] } }],
  [/^image_analyze$/, { emoji: "🖼️", it: ["Guardo l'immagine…", "Vedo cosa c'è nella foto…"], en: ["Looking at the image…", "Seeing what's in the photo…"] }],
  [/^audio_speak$/, { emoji: "🎙️", it: ["Preparo un audio…", "Registro un vocale…"], en: ["Recording audio…", "Recording a voice note…"] }],
  [/^audio_transcribe$/, { emoji: "🎧", it: ["Ascolto l'audio…", "Sento il vocale…"], en: ["Listening…", "Listening to the voice note…"] }],
  [/^email_(send|draft)$/, { emoji: "✉️", it: ["Scrivo un'email…"], en: ["Writing an email…"] }],
  [/^email_/, { emoji: "📬", it: ["Controllo la posta…"], en: ["Checking the mail…"] }],
  [/^(read|glob|grep|file_read|polpo_file_read|polpo_files_search)$/, { emoji: "📄", it: ["Leggo i file…"], en: ["Reading files…"], withDetail: { it: ["Leggo {d}…"], en: ["Reading {d}…"] } }],
  [/^(write|edit|file_write|polpo_file_write)$/, { emoji: "✍️", it: ["Scrivo un file…"], en: ["Writing a file…"], withDetail: { it: ["Scrivo {d}…"], en: ["Writing {d}…"] } }],
  [/^(bash|exec|shell|run_command)$/, { emoji: "⚙️", it: ["Eseguo un comando…"], en: ["Running a command…"] }],
  [/^(data_query|data_sql|polpo_data_)/, { emoji: "📊", it: ["Consulto i dati…", "Guardo i numeri…"], en: ["Looking at the data…", "Checking the numbers…"] }],
  [/^(create_task|create_mission|run_playbook|polpo_task_create|polpo_mission_)/, { emoji: "🗂️", it: ["Organizzo il lavoro…"], en: ["Setting up the work…"] }],
];

/**
 * The line for one tool call, or undefined for a tool not worth telling (memory, titles, internal steps).
 * `pick` chooses among the ways of saying it (default random; a fixed one in tests).
 */
export function toolProgressLine(name: string, detail: string | undefined, lang: ProgressLanguage, pick: (n: number) => number = (n) => Math.floor(Math.random() * n)): string | undefined {
  const kind = KINDS.find(([re]) => re.test(name))?.[1];
  if (!kind) return undefined;
  const d = detail?.replace(/\s+/g, " ").trim().slice(0, 60);
  const options = d && kind.withDetail ? kind.withDetail[lang] : kind[lang];
  const text = options[Math.min(options.length - 1, Math.max(0, pick(options.length)))]!.replace("{d}", d ?? "");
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
