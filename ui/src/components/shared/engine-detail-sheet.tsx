/**
 * The detail of an engine item (a profile, a gateway, the engine an agent runs on now), opened from
 * its compact card the way a connector opens its sheet from the Connectors page: the marks, name,
 * sentence and status pill on top, the details in the body, the actions at the bottom.
 */
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";

export function EngineDetailSheet({
  open, onOpenChange, testId, icon, title, subtitle, status, badges, children, actions,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testId?: string;
  icon: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** The status pill, the same one as on the card. */
  status?: React.ReactNode;
  /** Next to the pill: profile badge, origin, version… */
  badges?: React.ReactNode;
  children?: React.ReactNode;
  /** Buttons at the bottom (the main one last). */
  actions?: React.ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-lg" data-testid={testId}>
        <SheetHeader className="border-b">
          <div className="flex items-center gap-3 pr-6">
            {icon}
            <div className="min-w-0 flex-1">
              <SheetTitle className="truncate">{title}</SheetTitle>
              {subtitle ? <SheetDescription className="line-clamp-2">{subtitle}</SheetDescription> : <SheetDescription className="sr-only">Details</SheetDescription>}
            </div>
          </div>
          {(status || badges) && <div className="mt-2 flex flex-wrap items-center gap-2">{status}{badges}</div>}
        </SheetHeader>
        <div className="space-y-4 p-4 text-sm">{children}</div>
        {actions && <SheetFooter className="flex-row flex-wrap justify-end border-t">{actions}</SheetFooter>}
      </SheetContent>
    </Sheet>
  );
}

/** A titled block of the sheet's body. */
export function EngineDetailBlock({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="space-y-1.5" data-testid={testId}>
      <h4 className="text-label text-muted-foreground">{label}</h4>
      {children}
    </section>
  );
}
