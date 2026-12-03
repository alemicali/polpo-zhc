/**
 * An engine item (profile, gateway, harness, the engine an agent runs on now) as a compact row, the
 * same look as the agent page's connectors (agent-connectors-section.tsx): a small mark, the name with
 * its chips, one short status line, the status pill (from sm up) and small actions. The name and the
 * status line open the item's detail (EngineDetailSheet), like a connector opens its sheet.
 */
import { cn } from "@/lib/utils";

export function EngineRow({
  testId, openTestId, icon, title, chips, line, status, actions, onOpen, openLabel, className, ...data
}: {
  testId?: string;
  /** The test id of the button that opens the detail. */
  openTestId?: string;
  icon: React.ReactNode;
  title: React.ReactNode;
  /** Next to the name: profile badge, origin, "In use now"… */
  chips?: React.ReactNode;
  /** One short line under the name (truncated). */
  line?: React.ReactNode;
  status?: React.ReactNode;
  actions?: React.ReactNode;
  onOpen?: () => void;
  openLabel?: string;
  className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
  const text = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-sm font-medium">{title}</span>
        {chips}
      </span>
      {line && <span className="block truncate text-xs text-muted-foreground">{line}</span>}
    </>
  );
  return (
    <div data-slot="engine-row" data-testid={testId} {...data}
      className={cn("flex min-w-0 items-center gap-3 rounded-lg border border-border/40 bg-card/60 px-3 py-2 transition-colors hover:border-foreground/20", className)}>
      {icon}
      {onOpen ? (
        <button type="button" onClick={onOpen} aria-label={openLabel} data-testid={openTestId} className="min-w-0 flex-1 text-left">{text}</button>
      ) : (
        <div className="min-w-0 flex-1">{text}</div>
      )}
      {status && <span className="hidden shrink-0 sm:inline-flex">{status}</span>}
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  );
}

/** A small chip next to an engine row's name (the connectors' "Org" / "Personal" chip). */
export function EngineChip({ children, tone = "muted", title, testId }: {
  children: React.ReactNode; tone?: "muted" | "primary"; title?: string; testId?: string;
}) {
  return (
    <span title={title} data-testid={testId}
      className={cn("inline-flex shrink-0 items-center rounded-badge border px-1.5 py-0 text-micro",
        tone === "primary" ? "border-primary/40 bg-primary/10 text-primary" : "text-muted-foreground")}>
      {children}
    </span>
  );
}
