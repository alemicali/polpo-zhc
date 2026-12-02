/**
 * Small form primitives shared by the vault editors (Credentials tab, card and address forms).
 */
import { cn } from "@/lib/utils";

export function Field({
  label,
  hint,
  error,
  required,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  error?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <label className="text-xs font-medium text-foreground">
        {label}
        {required && <span className="text-destructive ml-0.5">*</span>}
      </label>
      {children}
      {error ? (
        <p className="text-micro text-destructive leading-tight">{error}</p>
      ) : hint ? (
        <div className="text-micro text-muted-foreground leading-tight">{hint}</div>
      ) : null}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={cn(
        "w-full flex items-center justify-between gap-3 rounded-md border border-border/50 bg-card/40 px-3 py-2 hover:border-primary/30 transition-colors text-left cursor-pointer",
      )}
    >
      <div className="min-w-0">
        <p className="text-xs font-medium">{label}</p>
        {hint && <p className="text-micro text-muted-foreground mt-0.5">{hint}</p>}
      </div>
      <span
        className={cn(
          "inline-flex h-5 w-9 shrink-0 items-center rounded-pill transition-colors",
          checked ? "bg-primary" : "bg-muted",
        )}
      >
        <span
          className={cn(
            "inline-block h-4 w-4 rounded-pill bg-background shadow-control transition-transform",
            checked ? "translate-x-4" : "translate-x-0.5",
          )}
        />
      </span>
    </button>
  );
}
