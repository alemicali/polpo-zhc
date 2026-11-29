/**
 * Page roots. Every routed page renders inside PersistentPageOutlet, a fixed, overflow-hidden box
 * (absolute inset-0): the document never scrolls, so a page that does not scroll itself has its
 * content below the fold cut off. A page's root is one of these two:
 *
 * - PageScroll: the page scrolls as one (lists, settings, dashboards). Its direct children never
 *   shrink (`*:shrink-0`): in a flex column a child with overflow-hidden (a table's rounded wrapper,
 *   a card) would otherwise shrink to the box's height and clip its own rows instead of making the
 *   page scroll — the Computers list stopped at the fold that way.
 * - PageFill: the page fills the box and its panes scroll themselves (chat, files, graphs, task
 *   tabs, virtualized lists). Its children must keep `min-h-0` down to their scroll container.
 *
 * tests/page-scroll.test.tsx checks every routed page uses one of them.
 */
import { forwardRef, type HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export const PAGE_SCROLL_CLASS = "flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-y-auto *:shrink-0";
export const PAGE_FILL_CLASS = "flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden";

type DivProps = HTMLAttributes<HTMLDivElement>;

export const PageScroll = forwardRef<HTMLDivElement, DivProps>(function PageScroll({ className, ...props }, ref) {
  return <div ref={ref} data-page-root="scroll" className={cn(PAGE_SCROLL_CLASS, className)} {...props} />;
});

export const PageFill = forwardRef<HTMLDivElement, DivProps>(function PageFill({ className, ...props }, ref) {
  return <div ref={ref} data-page-root="fill" className={cn(PAGE_FILL_CLASS, className)} {...props} />;
});
