import { useCallback, useEffect, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import type { ComputerDirListing, ComputerInput, ComputerSshStatus, ComputerTerminalSession } from "@polpo-ai/sdk";

export interface UseComputerFilesReturn {
  /** The directory shown (undefined until loaded). */
  listing: ComputerDirListing | undefined;
  isLoading: boolean;
  /** MACHINE_OFF when the computer is not running (start it), or the request's error. */
  error: Error | null;
  /** Open another directory (absolute path); sizes: also du of each entry. */
  open: (path?: string, o?: { sizes?: boolean }) => Promise<void>;
  refetch: (o?: { sizes?: boolean }) => Promise<void>;
  upload: (name: string, data: Blob | ArrayBuffer | Uint8Array, o?: { overwrite?: boolean }) => Promise<void>;
  remove: (path: string, o?: { recursive?: boolean }) => Promise<void>;
  mkdir: (name: string) => Promise<void>;
  move: (from: string, to: string, o?: { overwrite?: boolean }) => Promise<void>;
  downloadUrl: (path: string) => string;
}

/**
 * A remote computer's file manager: one directory at a time (default the VM user's home), with
 * upload, delete (confirmed by the caller), mkdir and move; the listing reloads after each change.
 */
export function useComputerFiles(id: string | undefined, initialPath?: string): UseComputerFilesReturn {
  const { client } = usePolpoContext();
  const [listing, setListing] = useState<ComputerDirListing>();
  const [path, setPath] = useState<string | undefined>(initialPath);
  const [isLoading, setLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const load = useCallback(async (p: string | undefined, o: { sizes?: boolean } = {}) => {
    if (!id) return;
    setLoading(true);
    try {
      const l = await client.listComputerFiles(id, { ...(p ? { path: p } : {}), ...(o.sizes ? { sizes: true } : {}) });
      setListing(l);
      setPath(l.path);
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoading(false);
    }
  }, [client, id]);
  useEffect(() => { void load(initialPath); }, [load, initialPath]);
  const need = () => { if (!id) throw new Error("No computer"); return id; };
  const join = (name: string) => (!path || path === "/" ? `/${name}` : `${path}/${name}`);
  return {
    listing, isLoading, error,
    open: (p, o) => load(p, o),
    refetch: (o) => load(path, o),
    upload: async (name, data, o) => { await client.uploadComputerFile(need(), join(name), data, o); await load(path); },
    remove: async (p, o) => { await client.deleteComputerFile(need(), p, { confirm: true, ...(o?.recursive ? { recursive: true } : {}) }); await load(path); },
    mkdir: async (name) => { await client.makeComputerDir(need(), join(name)); await load(path); },
    move: async (from, to, o) => { await client.moveComputerFile(need(), from, to, o); await load(path); },
    downloadUrl: (p) => client.computerFileDownloadUrl(need(), p),
  };
}

export interface UseComputerSshReturn {
  ssh: ComputerSshStatus | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Turn Tailscale SSH on or off (allowed: tailnet users, group:, tag:, autogroup:). */
  set: (o: { enabled: boolean; allowed?: string[] | null }) => Promise<ComputerSshStatus>;
}

/** SSH through the tailnet on a remote computer: status, the ssh command, the policy rule; on and off. */
export function useComputerSsh(id: string | undefined): UseComputerSshReturn {
  const { client } = usePolpoContext();
  const [ssh, setSsh] = useState<ComputerSshStatus>();
  const [isLoading, setLoading] = useState(!!id);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setSsh(await client.getComputerSsh(id));
      setError(null);
    } catch (err) {
      setError(err as Error);
    } finally {
      setLoading(false);
    }
  }, [client, id]);
  useEffect(() => { void refetch(); }, [refetch]);
  return {
    ssh, isLoading, error, refetch,
    set: async (o) => {
      if (!id) throw new Error("No computer");
      const s = await client.setComputerSsh(id, o);
      setSsh(s);
      return s;
    },
  };
}

export interface UseComputerControlReturn {
  /** A PNG of the desktop as an object URL (revoked on the next one), when taken. */
  screenshotUrl: string | undefined;
  screenshot: () => Promise<string>;
  /** Input: only while this person holds the computer (useComputerDesktop().takeover first). */
  input: (input: ComputerInput) => Promise<void>;
  openUrl: (url: string) => Promise<void>;
  terminals: ComputerTerminalSession[];
  refetchTerminals: () => Promise<void>;
  closeTerminal: (session: string) => Promise<void>;
}

/** Computer use for a person: desktop screenshots, input, a browser window; the operator terminals open on it. */
export function useComputerControl(id: string | undefined): UseComputerControlReturn {
  const { client } = usePolpoContext();
  const [screenshotUrl, setUrl] = useState<string>();
  const [terminals, setTerminals] = useState<ComputerTerminalSession[]>([]);
  const need = () => { if (!id) throw new Error("No computer"); return id; };
  const refetchTerminals = useCallback(async () => {
    if (!id) return;
    try { setTerminals((await client.getComputerTerminals(id)).sessions); } catch { /* keeps the last list */ }
  }, [client, id]);
  useEffect(() => { void refetchTerminals(); }, [refetchTerminals]);
  useEffect(() => () => { if (screenshotUrl) URL.revokeObjectURL(screenshotUrl); }, [screenshotUrl]);
  return {
    screenshotUrl,
    screenshot: async () => {
      const png = await client.getComputerScreenshot(need());
      const url = URL.createObjectURL(new Blob([png], { type: "image/png" }));
      setUrl(url);
      return url;
    },
    input: async (input) => { await client.sendComputerInput(need(), input); },
    openUrl: async (url) => { await client.openComputerBrowser(need(), url); },
    terminals, refetchTerminals,
    closeTerminal: async (session) => { await client.closeComputerTerminal(need(), session); await refetchTerminals(); },
  };
}
