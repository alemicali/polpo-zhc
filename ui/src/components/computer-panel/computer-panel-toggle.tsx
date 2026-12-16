/**
 * The computer and browser panel's toggle, for view headers: an icon with a dot once the
 * conversation or run used a computer or a browser (pulsing while a call runs). Light on purpose
 * (no panel code): the chat's toggle sits in headers loaded with every page.
 */
import { MonitorSmartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { setPanelOpen, useChatPanelStatus } from "@/lib/computer-panel-store";
import { cn } from "@/lib/utils";

export function ComputerPanelToggle({ open, count, live, onToggle, className }: {
  open: boolean;
  /** Computer or browser calls so far: a dot. */
  count: number;
  /** One is running now: the dot pulses. */
  live: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const label = open ? "Hide computer and browser" : "Show computer and browser";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            "relative h-8 w-8 rounded-lg",
            open ? "bg-primary/10 text-primary hover:bg-primary/15" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            className,
          )}
          onClick={onToggle}
          aria-label={label}
          aria-pressed={open}
          data-testid="computer-panel-toggle"
          data-active={count > 0 || undefined}
          data-live={live || undefined}
        >
          <MonitorSmartphone className="h-4 w-4" />
          {(count > 0 || live) && (
            <span
              className={cn("absolute right-1 top-1 h-2 w-2 rounded-pill ring-2 ring-background", live ? "animate-pulse bg-success" : "bg-primary")}
              aria-hidden
              data-testid="computer-panel-dot"
            />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="text-xs">
        {label}{count > 0 ? ` · ${count} ${count === 1 ? "step" : "steps"}` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

/** The chat's toggle, for any header: nothing while no chat (or a group) is open. */
export function ChatComputerPanelToggle({ className }: { className?: string }) {
  const status = useChatPanelStatus();
  if (!status.scope) return null;
  const scope = status.scope;
  return (
    <ComputerPanelToggle
      open={status.open}
      count={status.count}
      live={status.live}
      onToggle={() => setPanelOpen(scope, !status.open)}
      className={className}
    />
  );
}
