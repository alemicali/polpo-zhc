/**
 * «Desktop» (Daytona v2): drive the computer's desktop with screenshots and simple commands, for
 * when the live view is too heavy (a phone, a slow link).
 *
 * «Cattura schermo» shows a PNG of the display; while the person holds control a click on it is a
 * click on the desktop (scaled from the image's rendered size to its natural size), and the form
 * types text, sends keys, scrolls and opens a URL in the browser. Each command refreshes the
 * screenshot. Control is the same as the live view's: «Prendi il controllo» (the agent waits) and
 * «Restituisci».
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { useEvents, type ComputerDesktopView } from "@polpo-ai/react";
import { ArrowDown, ArrowUp, Camera, Globe, Hand, Keyboard, Loader2, Type, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { computersApi } from "@/lib/computers-api";
import { computerOperatorApi, errorCode, type ComputerInput } from "@/lib/computer-operator-api";
import { cn } from "@/lib/utils";
import { ErrorLine, Notice } from "./computer-operator-shared";
import { errorMessage } from "@/lib/computer-operator-utils";

const CONTROL_EVENTS = ["computer:takeover", "computer:changed"];

export function ComputerDesktopTab({ computerId }: { computerId: string }) {
  const [view, setView] = useState<ComputerDesktopView>();
  const [shot, setShot] = useState<string | null>(null);
  const [shooting, setShooting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [keys, setKeys] = useState("");
  const [url, setUrl] = useState("");
  const imgRef = useRef<HTMLImageElement>(null);
  const shotRef = useRef<string | null>(null);

  const loadView = useCallback(async () => {
    try { setView(await computersApi.desktop(computerId, true)); }
    catch (e) { setError(errorMessage(e)); }
  }, [computerId]);
  useEffect(() => { void loadView(); }, [loadView]);

  // live: who holds control changes (takeover, release, timeout)
  const { events } = useEvents(CONTROL_EVENTS, 5);
  const latest = events.at(-1);
  const [handled, setHandled] = useState(latest?.id);
  useEffect(() => {
    if (!latest || handled === latest.id) return;
    setHandled(latest.id);
    if ((latest.data as { id?: string } | undefined)?.id === computerId) void loadView();
  }, [latest, handled, computerId, loadView]);

  useEffect(() => () => { if (shotRef.current) URL.revokeObjectURL(shotRef.current); }, []);

  const capture = useCallback(async () => {
    setShooting(true);
    setError(null);
    try {
      const blob = await computerOperatorApi.screenshot(computerId);
      const next = URL.createObjectURL(blob);
      if (shotRef.current) URL.revokeObjectURL(shotRef.current);
      shotRef.current = next;
      setShot(next);
    } catch (e) {
      setError(errorCode(e) === "NO_DISPLAY" ? "Il desktop non è attivo: avvia la vista Live per catturare lo schermo." : errorMessage(e));
    } finally {
      setShooting(false);
    }
  }, [computerId]);

  const holder = view?.control.holder ?? "agent";
  const mine = view?.viewer?.mode === "control" || (holder === "person" && !view?.viewer);
  const canAct = holder === "person" && mine;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      // let the desktop draw before the new screenshot
      await new Promise((r) => setTimeout(r, 400));
      await capture();
    } catch (e) {
      setError(errorCode(e) === "NOT_HELD" ? "Non hai il controllo: prendilo prima di mandare comandi." : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const send = (input: ComputerInput) => act(() => computerOperatorApi.input(computerId, input));

  const onImageClick = (e: MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current;
    if (!img || !canAct || busy) return;
    const rect = img.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * img.naturalWidth);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * img.naturalHeight);
    void send({ action: "click", x, y });
  };

  const control = async (fn: () => Promise<ComputerDesktopView>) => {
    setBusy(true);
    setError(null);
    try { setView(await fn()); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const submit = (fn: () => void) => (e: FormEvent) => { e.preventDefault(); fn(); };

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="computer-desktop-tab">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void capture()} disabled={shooting} data-testid="computer-desktop-capture">
          {shooting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Camera className="h-3.5 w-3.5" />} Cattura schermo
        </Button>
        <span className="text-xs text-muted-foreground" data-testid="computer-desktop-holder">
          {holder === "person" ? `Controllo: ${mine ? "tu" : view?.control.person ?? "una persona"}` : "Controllo: l'agente"}
        </span>
        {holder === "agent" && (
          <Button size="sm" variant="outline" onClick={() => void control(() => computersApi.takeover(computerId))} disabled={busy} data-testid="computer-desktop-takeover">
            <Hand className="h-3.5 w-3.5" /> Prendi il controllo
          </Button>
        )}
        {holder === "person" && mine && (
          <Button size="sm" variant="outline" onClick={() => void control(() => computersApi.release(computerId))} disabled={busy} data-testid="computer-desktop-release">
            <Undo2 className="h-3.5 w-3.5" /> Restituisci
          </Button>
        )}
      </div>

      {!canAct && (
        <Notice tone="info" testId="computer-desktop-not-held">
          I comandi funzionano solo mentre hai il controllo: l'agente aspetta.
        </Notice>
      )}

      <ErrorLine error={error} testId="computer-desktop-error" />

      {shot ? (
        <div className="relative min-w-0 overflow-hidden rounded-control border bg-muted/40">
          <img
            ref={imgRef}
            src={shot}
            alt="Schermo del computer"
            onClick={onImageClick}
            className={cn("block h-auto w-full", canAct && !busy ? "cursor-crosshair" : "cursor-default")}
            data-testid="computer-desktop-screenshot"
          />
          {busy && <div className="absolute inset-0 flex items-center justify-center bg-background/40"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Nessuna cattura: premi «Cattura schermo». {canAct ? "Poi clicca sull'immagine per cliccare sul desktop." : ""}</p>
      )}

      <fieldset disabled={!canAct || busy} className="grid min-w-0 gap-2 sm:grid-cols-2" data-testid="computer-desktop-controls">
        <form className="flex min-w-0 gap-1.5" onSubmit={submit(() => { if (text) void send({ action: "type", text }).then(() => setText("")); })}>
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Testo da scrivere" className="h-8 min-w-0 text-xs" aria-label="Testo da scrivere" data-testid="computer-desktop-text" />
          <Button size="sm" type="submit" variant="secondary"><Type className="h-3.5 w-3.5" /> Scrivi</Button>
        </form>
        <form className="flex min-w-0 gap-1.5" onSubmit={submit(() => { if (keys.trim()) void send({ action: "key", keys: keys.trim() }); })}>
          <Input value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="Tasti, es. ctrl+l, Return" className="h-8 min-w-0 font-mono text-xs" aria-label="Tasti" data-testid="computer-desktop-keys" />
          <Button size="sm" type="submit" variant="secondary"><Keyboard className="h-3.5 w-3.5" /> Invia</Button>
        </form>
        <form className="flex min-w-0 gap-1.5" onSubmit={submit(() => { if (url.trim()) void act(() => computerOperatorApi.openBrowser(computerId, url.trim())); })}>
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" className="h-8 min-w-0 text-xs" aria-label="Indirizzo" data-testid="computer-desktop-url" />
          <Button size="sm" type="submit" variant="secondary"><Globe className="h-3.5 w-3.5" /> Apri nel browser</Button>
        </form>
        <div className="flex gap-1.5">
          <Button size="sm" variant="outline" onClick={() => void send({ action: "scroll", direction: "up", amount: 5 })} data-testid="computer-desktop-scroll-up">
            <ArrowUp className="h-3.5 w-3.5" /> Su
          </Button>
          <Button size="sm" variant="outline" onClick={() => void send({ action: "scroll", direction: "down", amount: 5 })} data-testid="computer-desktop-scroll-down">
            <ArrowDown className="h-3.5 w-3.5" /> Giù
          </Button>
        </div>
      </fieldset>
    </div>
  );
}
