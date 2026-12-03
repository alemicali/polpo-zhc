/**
 * A list that shows its first `limit` items and a «+N more» button that expands it (and «Show less»
 * to fold it again), so a sidebar card with lots of data (an agent managing 20 agents, 20 computers,
 * 20 skills) stays short without hiding anything for good. `chips`: the items wrap as chips.
 */
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export function CollapsibleList<T>({
  items, limit = 5, render, itemKey, chips = false, className, testId, label,
}: {
  items: ReadonlyArray<T>;
  limit?: number;
  render: (item: T, index: number) => ReactNode;
  itemKey: (item: T, index: number) => string;
  chips?: boolean;
  className?: string;
  testId?: string;
  /** What the items are, for the button's accessible name ("direct reports", "skills"). */
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const hidden = Math.max(0, items.length - limit);
  const shown = open || hidden === 0 ? items : items.slice(0, limit);
  const toggle = hidden > 0 && (
    <button
      type="button"
      onClick={() => setOpen((o) => !o)}
      aria-expanded={open}
      aria-label={open ? `Show fewer ${label ?? "items"}` : `Show ${hidden} more ${label ?? "items"}`}
      className={cn(
        "rounded-sm text-caption text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        chips ? "px-1.5 py-0.5" : "mt-1 self-start",
      )}
      data-testid={testId ? `${testId}-toggle` : undefined}
    >
      {open ? "Show less" : `+${hidden} more`}
    </button>
  );
  return (
    <div className={cn(chips ? "flex min-w-0 flex-wrap items-center gap-1.5" : "flex min-w-0 flex-col gap-1", className)} data-testid={testId} data-count={items.length}>
      {shown.map((item, i) => (
        <div key={itemKey(item, i)} className={cn("min-w-0", chips ? "max-w-full" : "w-full")}>{render(item, i)}</div>
      ))}
      {toggle}
    </div>
  );
}
