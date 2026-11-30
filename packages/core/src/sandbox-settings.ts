/**
 * Sandbox settings validation, kept apart from sandbox.ts so that computers.ts can use it without
 * importing sandbox.ts at runtime. sandbox.ts re-exports computers.ts: importing sandbox.ts back
 * from computers.ts made a cycle, and a module loader that evaluated computers.ts first (vitest)
 * then saw a sandbox.ts without the names computers.ts re-exports, such as tailnetEgressFor.
 */
import { resolveRuntimeSandboxOptions, type RuntimeSandboxOptions } from "./runtime-sandbox.js";
import type { RemoteSandboxProvider, SandboxProviderId, SandboxSettings } from "./sandbox.js";

export const REMOTE_SANDBOX_PROVIDERS: readonly RemoteSandboxProvider[] = ["daytona", "e2b"];

/** Keep only well-formed sandbox settings (unknown keys and wrong types are dropped). */
export function normalizeSandboxSettings(raw: unknown): SandboxSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, any>;
  const providers: SandboxProviderId[] = ["local", "bwrap", "docker", "daytona", "e2b"];
  const isProvider = (v: unknown): v is SandboxProviderId => typeof v === "string" && (providers as string[]).includes(v);
  const out: SandboxSettings = {};
  if (isProvider(r.provider)) out.provider = r.provider;
  if (Array.isArray(r.allowedProviders)) {
    const list = r.allowedProviders.filter(isProvider);
    if (list.length) out.allowedProviders = list;
  }
  if (r.network && typeof r.network === "object" && ["deny", "allowlist", "open", "unrestricted"].includes(r.network.mode)) {
    out.network = { mode: r.network.mode };
    if (Array.isArray(r.network.allow)) out.network.allow = r.network.allow.filter((d: unknown) => typeof d === "string" && d.trim()).map((d: string) => d.trim());
  }
  if (r.resources && typeof r.resources === "object") {
    const res: Record<string, number> = {};
    for (const key of ["cpus", "memoryMb", "diskMb", "timeoutMin"]) {
      if (typeof r.resources[key] === "number" && r.resources[key] > 0) res[key] = r.resources[key];
    }
    if (Object.keys(res).length) out.resources = res;
  }
  if (typeof r.allowLocal === "boolean") out.allowLocal = r.allowLocal;
  if (typeof r.confineExternalContent === "boolean") out.confineExternalContent = r.confineExternalContent;
  if (typeof r.chatIdleMinutes === "number" && r.chatIdleMinutes > 0) out.chatIdleMinutes = r.chatIdleMinutes;
  if (typeof r.chatRemote === "boolean") out.chatRemote = r.chatRemote;
  if (typeof r.computer === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(r.computer)) out.computer = r.computer;
  // the egress proxy of an ephemeral remote machine, and what goes through it
  if (typeof r.egress === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(r.egress.trim())) out.egress = r.egress.trim();
  if (r.egressScope === "browser" || r.egressScope === "all") out.egressScope = r.egressScope;
  if (r.imageRef && typeof r.imageRef === "object" && typeof r.imageRef.image === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(r.imageRef.image)) {
    out.imageRef = { image: r.imageRef.image, ...(typeof r.imageRef.version === "string" && /^\d+\.\d+\.\d+$/.test(r.imageRef.version) ? { version: r.imageRef.version } : {}) };
  }
  if (typeof r.ephemeralMax === "number" && Number.isInteger(r.ephemeralMax) && r.ephemeralMax >= 0 && r.ephemeralMax <= 1000) out.ephemeralMax = r.ephemeralMax;
  // isolation, lifecycle and volumes are validated by open Polpo's resolver
  const runtime = resolveRuntimeSandboxOptions({ sandbox: r as RuntimeSandboxOptions });
  if (runtime?.isolation) out.isolation = runtime.isolation;
  // settings saved before the names were aligned with open Polpo (lifecycle.isolation)
  else if (r.lifecycle?.isolation === "reuse" || r.lifecycle?.isolation === "fresh") out.isolation = r.lifecycle.isolation;
  if (runtime?.lifecycle) out.lifecycle = runtime.lifecycle;
  if (runtime?.volumes) out.volumes = runtime.volumes;
  if (r.warm && typeof r.warm === "object") {
    const w: Partial<Record<RemoteSandboxProvider, number>> = {};
    for (const p of REMOTE_SANDBOX_PROVIDERS) {
      const v = r.warm[p];
      if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 20) w[p] = v;
    }
    if (Object.keys(w).length) out.warm = w;
  }
  if (r.providers && typeof r.providers === "object") {
    const opts: SandboxSettings["providers"] = {};
    for (const p of providers) if (r.providers[p] && typeof r.providers[p] === "object") opts[p] = r.providers[p];
    if (Object.keys(opts).length) out.providers = opts;
  }
  return Object.keys(out).length ? out : undefined;
}
