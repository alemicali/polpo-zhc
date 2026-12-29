/**
 * An agent without a picture: its jelly creature (src/lib/jelly.ts), alive. It wobbles, squashes,
 * leans, hops now and then, blinks and glances; while the agent works it bounces.
 */
import { memo, useCallback, useMemo, useRef } from "react";
import { useCreature } from "@/hooks/use-creature";
import { JELLY_STILL, jellyFrame, jellyLook, jellyMotion } from "@/lib/jelly";
import { cn } from "@/lib/utils";

export const JellyAvatar = memo(function JellyAvatar({ name, working = false, slow = false, className }: {
  /** The agent's technical name: it decides the shape and the eyes. */
  name: string;
  working?: boolean;
  slow?: boolean;
  /** Size and colour (text-agent-N). */
  className?: string;
}) {
  const box = useRef<SVGSVGElement>(null);
  const body = useRef<SVGPathElement>(null);
  const eyes = useRef<SVGPathElement>(null);
  const look = useMemo(() => jellyLook(name), [name]);
  const still = useMemo(() => jellyFrame(look.shape, look.eyes, JELLY_STILL), [look]);

  const draw = useCallback((f: { body: string; eyes: string }) => {
    body.current?.setAttribute("d", f.body);
    eyes.current?.setAttribute("d", f.eyes);
  }, []);
  const move = useCallback((time: number) => draw(jellyFrame(look.shape, look.eyes, jellyMotion(time, look.seed, working), time)), [draw, look, working]);
  const rest = useCallback(() => draw(still), [draw, still]);
  useCreature(box, move, rest, slow);

  return (
    <svg ref={box} viewBox="0 0 100 100" aria-hidden className={cn("block shrink-0 overflow-visible", className)} data-testid="jelly-avatar" data-shape={look.shape}>
      <path ref={body} d={still.body} fill="currentColor" />
      {/* the eyes: the body's colour, four fifths darker */}
      <path ref={eyes} d={still.eyes} className="jelly-eyes" />
    </svg>
  );
});
