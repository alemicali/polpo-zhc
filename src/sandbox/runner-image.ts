/**
 * The Polpo runner image: its recipe and the per-provider builders, shared by
 * scripts/build-sandbox-images.mjs (the CLI that builds the runner image itself) and by the server
 * (computer images: src/sandbox/computer-images.ts builds the runner recipe plus a registry image's
 * extra layers with the same builders).
 *
 * The tools agents use in a VM are preinstalled, so nothing is downloaded at run time:
 *   - agent-browser + Google Chrome (vm-4; agents' browsers are real Chrome, never Chromium: sites
 *     flag Chromium as a bot), agent-browser's Chromium with every shared library it needs, and
 *     fonts; playwright-core (pdf_create renders HTML with that Chromium, in the VM)
 *   - mountpoint-s3, rclone and FUSE (storage mounts)
 *   - tun2socks, iproute2, nftables (vm-5): computers whose whole traffic goes out through their egress proxy
 *   - tailscale + tailscaled (a pinned release, checksum checked): computers whose browser goes out
 *     through a tailnet-only egress proxy join the tailnet from inside the VM
 *   - git, curl, python3 (+ edge-tts), poppler-utils, sudo, node 22
 *   - a desktop for the live view and "take control" (vm-4): Xvfb + an XFCE session, x11vnc,
 *     websockify, xdotool, xclip/xsel, locales it_IT.UTF-8 and en_US.UTF-8, tzdata
 *   - pnpm (PNPM_VERSION, activated with corepack) for agent harness bootstraps
 *
 * This file is loaded by Node directly (type stripping) from the .mjs script: erasable TypeScript
 * only (no enums, no parameter properties) and no relative imports. Keys are never logged.
 */

export const BASE_IMAGE = "node:22-bookworm-slim";
/**
 * Daytona v2 image name of the runner: bump the revision when ROOT_STEPS/USER_STEPS/BASE_IMAGE
 * change (Polpo's DAYTONA_V2_RUNNER_IMAGE in packages/core/src/sandbox.ts must match; a test checks
 * it). A named v2 image with other contents cannot be rebuilt under the same name.
 */
export const DAYTONA_V2_IMAGE = "polpo-runner-vm-5";
/** pnpm for agent harness bootstraps (src/adapters/harness-engine.ts HARNESS_PNPM_VERSION must match; a test checks it). */
export const PNPM_VERSION = "10.30.1";

/** The runner's Daytona v0 snapshot name for a Polpo release ("polpo-runner-<version>"). */
export function runnerDaytonaSnapshot(version: string): string {
  return `polpo-runner-${version}`;
}

/** The runner's E2B template name for a Polpo release ("polpo-runner-<version with dashes>"). */
export function runnerE2BTemplate(version: string): string {
  return `polpo-runner-${version.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
}

/**
 * The desktop (src/sandbox/desktop.ts: DESKTOP_VIEW_PACKAGES, DESKTOP_XFCE_PACKAGES and
 * DESKTOP_XFCE_EXTRA_PACKAGES; openbox is only the fallback of VMs where XFCE cannot be installed).
 */
export const DESKTOP_PACKAGES = [
  "xvfb", "x11-xkb-utils", "x11-xserver-utils", "xclip", "xsel", "x11vnc", "websockify", "xdotool",
  "xfce4", "xfce4-terminal", "thunar", "mousepad", "xfce4-taskmanager", "dbus-x11",
  "at-spi2-core", "fonts-dejavu", "fonts-liberation", "tango-icon-theme", "adwaita-icon-theme", "librsvg2-common", "locales", "tzdata",
];

/** Debian packages: baseline tools, PDF text, python for edge-tts, FUSE, every library agent-browser's Chromium links against, fonts. */
export const APT_PACKAGES = [
  "git", "curl", "ca-certificates", "sudo", "unzip", "procps", "fuse3", "libfuse2",
  // the full egress tunnel (egressMode "full", src/sandbox/egress-tunnel.ts): ip rules/routes and nft marks (vm-5)
  "iproute2", "nftables",
  "poppler-utils", "python3", "python3-pip",
  "libnss3", "libnspr4", "libatk1.0-0", "libatk-bridge2.0-0", "libcups2", "libxkbcommon0", "libxcomposite1",
  "libxdamage1", "libxrandr2", "libgbm1", "libxss1", "libasound2", "libpangocairo-1.0-0", "libpango-1.0-0",
  "libcairo2", "libwayland-client0", "libxshmfence1", "libxfixes3", "libxext6", "libxcursor1", "libxi6",
  "libxtst6", "libxrender1", "libxinerama1", "libdbus-1-3", "libatspi2.0-0", "libdrm2", "libx11-xcb1",
  "fonts-liberation", "fonts-dejavu-core", "fonts-noto-color-emoji",
  // the computer's desktop (src/sandbox/desktop.ts DESKTOP_IMAGE_PACKAGES; a test checks they match):
  // a virtual display, a VNC server (password-protected, local only), websockify (what the preview
  // link reaches), the keyboard layout and clipboard tools, and XFCE without recommends
  ...DESKTOP_PACKAGES,
];

/**
 * Tailscale for computers going out through a tailnet-only proxy (src/sandbox/tailnet-egress.ts
 * pins the same release for VMs without it; a test checks they match).
 */
export const TAILSCALE_VERSION = "1.104.7";
export const TAILSCALE_SHA256 = {
  amd64: "e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c",
  arm64: "d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484",
};
const TAILSCALE_STEP =
  `case "$(uname -m)" in x86_64|amd64) A=amd64; S=${TAILSCALE_SHA256.amd64};; aarch64|arm64) A=arm64; S=${TAILSCALE_SHA256.arm64};; *) echo "unsupported architecture" >&2; exit 1;; esac`
  + ` && F=tailscale_${TAILSCALE_VERSION}_$A && curl -fsSL -o /tmp/ts.tgz "https://pkgs.tailscale.com/stable/$F.tgz"`
  + ` && echo "$S  /tmp/ts.tgz" | sha256sum -c - && tar xzf /tmp/ts.tgz -C /tmp`
  + ` && install -m 755 "/tmp/$F/tailscale" "/tmp/$F/tailscaled" /usr/local/bin/ && rm -rf /tmp/ts.tgz "/tmp/$F" && tailscale version`;

/**
 * tun2socks for computers whose whole traffic goes out through their egress proxy (egressMode
 * "full"; src/sandbox/egress-tunnel.ts pins the same release for VMs without it; a test checks they match).
 */
export const TUN2SOCKS_VERSION = "2.6.0";
export const TUN2SOCKS_SHA256 = {
  amd64: "2c4d9891ca898ecb2b582d158612d44c66793008328852b3465b77828c867e77",
  arm64: "a5b326f79585851a7518b1072e1e2610d0a1ca6803b92f0630fcf97c035b5c81",
};
const TUN2SOCKS_STEP =
  `case "$(uname -m)" in x86_64|amd64) A=amd64; S=${TUN2SOCKS_SHA256.amd64};; aarch64|arm64) A=arm64; S=${TUN2SOCKS_SHA256.arm64};; *) echo "unsupported architecture" >&2; exit 1;; esac`
  + ` && F=tun2socks-linux-$A && curl -fsSL -o /tmp/t2s.zip "https://github.com/xjasonlyu/tun2socks/releases/download/v${TUN2SOCKS_VERSION}/$F.zip"`
  + ` && echo "$S  /tmp/t2s.zip" | sha256sum -c - && unzip -q -o /tmp/t2s.zip -d /tmp/t2s`
  + ` && install -m 755 "/tmp/t2s/$F" /usr/local/bin/tun2socks && rm -rf /tmp/t2s.zip /tmp/t2s && tun2socks -version`;

/** Google Chrome from Google's .deb (apt-get pulls its libraries), only when it is not there yet. */
export const CHROME_DEB_URL = "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";
const CHROME_STEP =
  `command -v google-chrome >/dev/null 2>&1 || { [ "$(dpkg --print-architecture)" = amd64 ] || { echo "Google Chrome needs amd64" >&2; exit 1; }; `
  + `curl -fsSL -o /tmp/google-chrome.deb ${CHROME_DEB_URL} && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y /tmp/google-chrome.deb `
  + `&& rm -rf /tmp/google-chrome.deb /var/lib/apt/lists/*; } && google-chrome --version`;

/** One apt-get install step (what the runner's first step and a computer image's apt layer run). */
export function aptInstallStep(packages: readonly string[]): string {
  return `apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*`;
}

/** One pip install step (slim Debian is PEP 668 locked: system-wide on purpose, the VM is the environment). */
export function pipInstallStep(packages: readonly string[]): string {
  return `pip install --no-cache-dir --break-system-packages ${packages.join(" ")}`;
}

/** One global npm install step. */
export function npmInstallStep(packages: readonly string[]): string {
  return `npm install -g ${packages.join(" ")} && npm cache clean --force`;
}

/** Steps run as root, in order (shared by every provider and the printed Dockerfile). */
export const ROOT_STEPS = [
  aptInstallStep(APT_PACKAGES),
  // mountpoint-s3 (S3/R2 FUSE mount), for this machine's architecture
  `ARCH=$(uname -m) && curl -fsSL "https://s3.amazonaws.com/mountpoint-s3-release/latest/$ARCH/mount-s3.deb" -o /tmp/mount-s3.deb && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y /tmp/mount-s3.deb && rm -rf /tmp/mount-s3.deb /var/lib/apt/lists/*`,
  // rclone (what Polpo mounts granted buckets with)
  "curl -fsSL https://rclone.org/install.sh | bash",
  // tailscale (userspace networking: no TUN, no root needed when it runs)
  TAILSCALE_STEP,
  // tun2socks: the full egress tunnel (a TUN device whose traffic goes to the tailnet forwarder)
  TUN2SOCKS_STEP,
  // edge-tts: free voices for audio_speak (slim Debian is PEP 668 locked)
  pipInstallStep(["edge-tts"]),
  // agent-browser CLI (its Chromium is downloaded per user, below, for pdf_create only); playwright-core for pdf_create
  npmInstallStep(["agent-browser", "playwright-core"]),
  // Google Chrome (vm-4): the browser agents use (src/tools/agent-chrome.ts installs it the same way in
  // VMs from older images). Google ships Linux builds for amd64 only.
  CHROME_STEP,
  // pnpm 10 for agent harness bootstraps (corepack ships with node 22; pinned, no download prompt)
  `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack prepare pnpm@${PNPM_VERSION} --activate && corepack enable pnpm && pnpm --version`,
  "sed -i 's/^# *user_allow_other/user_allow_other/' /etc/fuse.conf || true",
  // the desktop's languages (Italian by default, English): generated once, not at every start
  "sed -i 's/^# *\\(it_IT.UTF-8 UTF-8\\)/\\1/; s/^# *\\(en_US.UTF-8 UTF-8\\)/\\1/' /etc/locale.gen && locale-gen",
];

/** agent-browser's Chromium (pdf_create renders with it; agents' browsers use Google Chrome), in the home of the user commands run as. */
export const USER_STEPS = ["agent-browser install"];

/** A recipe as steps: the base image, then root steps, then steps as the user commands run as. */
export interface ImageSteps {
  baseImage: string;
  root: string[];
  user: string[];
}

/** The runner recipe as steps (a computer image appends its layers to these). */
export function runnerSteps(): ImageSteps {
  return { baseImage: BASE_IMAGE, root: [...ROOT_STEPS], user: [...USER_STEPS] };
}

/** The same image as a Dockerfile (for docker, other providers, or review). */
export function dockerfileOf(steps: ImageSteps, labels: { title: string; version: string }): string {
  return [
    `FROM ${steps.baseImage}`,
    `LABEL org.opencontainers.image.title="${labels.title}" org.opencontainers.image.version="${labels.version}"`,
    ...steps.root.map((s) => `RUN ${s}`),
    ...steps.user.map((s) => `RUN ${s}`),
    "",
  ].join("\n");
}

// ── Builders (one per provider) ─────────────────────────────────────────

/** What a builder makes: a name, the steps, and where it reports progress (never a key). */
export interface ProviderBuild {
  /** The provider-side name (snapshot, image or template). */
  name: string;
  steps: ImageSteps;
  /** Delete and rebuild an image that already exists. */
  force?: boolean;
  /** Progress, one line at a time ("building image …"). */
  log?: (line: string) => void;
  /** The provider's own build log, as it streams (when it streams one). */
  onBuildLog?: (line: string) => void;
}

export interface DaytonaV0Credentials { apiKey?: string; apiUrl?: string; target?: string }
export interface DaytonaV2Credentials { apiKey?: string; region?: string }
export interface E2BCredentials { apiKey?: string; domain?: string }

const elapsed = (t0: number) => `${Math.round((Date.now() - t0) / 1000)} s`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (chunk: unknown) => String(chunk).split("\n").map((l) => l.trimEnd()).filter(Boolean);

/**
 * Daytona v0: a snapshot built from the SDK's declarative Image. Idempotent: one that exists and is
 * usable is left alone (force: deleted and rebuilt). `client` is injectable for tests.
 */
export async function buildDaytonaSnapshot(creds: DaytonaV0Credentials, b: ProviderBuild, client?: any): Promise<string> {
  const log = b.log ?? (() => undefined);
  const { Image } = await import("@daytona/sdk");
  if (!client) {
    const { Daytona } = await import("@daytona/sdk");
    client = new Daytona({ apiKey: creds.apiKey, apiUrl: creds.apiUrl || undefined, target: creds.target || undefined });
  }
  const existing = await client.snapshot.get(b.name).catch(() => undefined);
  if (existing && !b.force && !/error|failed/i.test(String(existing.state))) {
    log(`snapshot ${b.name} already exists (state ${existing.state})`);
    return b.name;
  }
  if (existing) {
    log(`deleting snapshot ${b.name} (state ${existing.state}) to rebuild it`);
    await client.snapshot.delete(existing);
    // deletion is asynchronous: the name is free once the snapshot is gone
    for (let i = 0; i < 60 && await client.snapshot.get(b.name).catch(() => undefined); i++) await sleep(5000);
  }
  // Daytona runs commands as the image's user (root here): user steps run as root too
  const image = Image.base(b.steps.baseImage).runCommands(...b.steps.root, ...b.steps.user);
  const t0 = Date.now();
  log(`building snapshot ${b.name} from ${b.steps.baseImage}…`);
  let lastLine = "";
  const snapshot = await client.snapshot.create(
    { name: b.name, image, resources: { cpu: 2, memory: 4, disk: 10 } },
    { timeout: 0, onLogs: (chunk: unknown) => { for (const l of lines(chunk)) { lastLine = l; b.onBuildLog?.(l); } } },
  );
  log(`snapshot ${snapshot.name} ${snapshot.state} in ${elapsed(t0)}${lastLine && !/active/i.test(snapshot.state) ? ` (last log: ${lastLine.slice(0, 200)})` : ""}`);
  if (!/active/i.test(String(snapshot.state))) throw new Error(`Daytona snapshot ended in state ${snapshot.state}${snapshot.errorReason ? `: ${snapshot.errorReason}` : ""}`);
  return b.name;
}

/** How long a v2 image build may take (it installs Chromium and its libraries). */
export const DAYTONA_V2_BUILD_SECONDS = 60 * 60;

/**
 * Daytona v2 (`@daytona/sdk` 2.x, aliased @daytona/sdk-v2): the steps as an ImageBuilder, built as
 * a named image in the project the key belongs to. v2 sandboxes are Linux VMs; the image carries no
 * size (each sandbox is sized when it is created). `client` is injectable for tests (a v2 client:
 * images.get/build/delete).
 */
export async function buildDaytonaV2Image(creds: DaytonaV2Credentials, b: ProviderBuild, client?: any): Promise<string> {
  const log = b.log ?? (() => undefined);
  if (!client) {
    const { Daytona } = await import("@daytona/sdk-v2");
    client = new Daytona({ apiKey: creds.apiKey }).v2;
  }
  const { ImageBuilder } = await import("@daytona/sdk-v2/v2");
  const region = creds.region || undefined;
  let existing = await client.images.get(b.name).catch(() => undefined);
  if (existing && !b.force && /pending|building/i.test(String(existing.status))) {
    log(`image ${b.name} is being built (${existing.status}): waiting for it`);
    existing = await client.images.get(existing.id, { wait: "ready", timeoutSeconds: DAYTONA_V2_BUILD_SECONDS });
  }
  if (existing && !b.force && existing.status === "ready") {
    log(`image ${b.name} already exists (${existing.status}, class ${existing.sandboxClass})`);
    return b.name;
  }
  if (existing) {
    log(`deleting image ${b.name} (${existing.status}) to rebuild it`);
    await client.images.delete(existing.id);
    for (let i = 0; i < 60 && await client.images.get(b.name).catch(() => undefined); i++) await sleep(5000);
  }
  // commands run as the image's user (root here): user steps run as root too
  const builder = ImageBuilder.fromRegistry(b.steps.baseImage).runCommands(...b.steps.root, ...b.steps.user);
  const t0 = Date.now();
  log(`building image ${b.name} from ${b.steps.baseImage}${region ? ` in ${region}` : ""}…`);
  const submitted = await client.images.build(builder, { name: b.name, ...(region ? { region } : {}) });
  const image = await client.images.get(submitted.id, { wait: "ready", timeoutSeconds: DAYTONA_V2_BUILD_SECONDS });
  log(`image ${image.name ?? b.name} (${image.id}) ${image.status} in ${elapsed(t0)}, class ${image.sandboxClass}`);
  if (image.status !== "ready") throw new Error(`Daytona v2 image ended ${image.status}${image.error ? `: ${image.error}` : ""}`);
  return b.name;
}

/**
 * E2B: a template built with the SDK's Template builder (root steps as root, user steps as "user").
 * Idempotent unless force. `sdk` is injectable for tests ({ Template }).
 */
export async function buildE2BTemplate(creds: E2BCredentials, b: ProviderBuild, sdk?: any): Promise<string> {
  const log = b.log ?? (() => undefined);
  const { Template } = sdk ?? await import("e2b");
  const conn = { apiKey: creds.apiKey, ...(creds.domain ? { domain: creds.domain } : {}) };
  if (!b.force && await Template.exists(b.name, conn).catch(() => false)) {
    log(`template ${b.name} already exists`);
    return b.name;
  }
  // E2B runs commands as "user": the user steps go in that user's home
  let template = Template().fromImage(b.steps.baseImage).setUser("root").runCmd(b.steps.root);
  if (b.steps.user.length) template = template.setUser("user").runCmd(b.steps.user);
  const t0 = Date.now();
  log(`building template ${b.name} from ${b.steps.baseImage}…`);
  const info = await Template.build(template, b.name, {
    ...conn, cpuCount: 2, memoryMB: 4096, skipCache: !!b.force,
    ...(b.onBuildLog ? { onBuildLogs: (entry: unknown) => { for (const l of lines((entry as { message?: string })?.message ?? entry)) b.onBuildLog!(l); } } : {}),
  });
  log(`template ${info.name ?? b.name} (${info.templateId}) built in ${elapsed(t0)}`);
  return b.name;
}
