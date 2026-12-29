/** Polpo itself: Otto the octopus (src/lib/otto.ts), alive, wherever the agents have their avatar. */
import { memo, useCallback, useId, useRef } from "react";
import ottoArt from "@/assets/otto.webp";
import { useCreature } from "@/hooks/use-creature";
import { OTTO_EYES, OTTO_STILL, ottoLid, ottoMouth, ottoPose, ottoTransform, type OttoPose } from "@/lib/otto";
import { cn } from "@/lib/utils";

/** The art's own colours: the skin around each eye (top, bottom), the lash, the mouth. */
const LIDS = [["#f4765a", "#f27455"], ["#d85743", "#cf503d"]] as const;
const LASH = "#9e3a2c";
const INK = "#4a1712";

export const OttoAvatar = memo(function OttoAvatar({ working = false, slow = false, className }: {
  working?: boolean;
  slow?: boolean;
  /** Size. */
  className?: string;
}) {
  const id = useId();
  const box = useRef<SVGSVGElement>(null);
  const figure = useRef<SVGGElement>(null);
  const mouth = useRef<SVGPathElement>(null);

  const draw = useCallback((pose: OttoPose) => {
    figure.current?.setAttribute("transform", ottoTransform(pose));
    mouth.current?.setAttribute("d", ottoMouth(pose.mouth));
    box.current?.querySelectorAll<SVGGElement>("[data-eye]").forEach((g, i) => {
      const { lid, lash, lashOpacity } = ottoLid(OTTO_EYES[i]!, pose.lid);
      g.children[0]!.setAttribute("d", lid);
      g.children[1]!.setAttribute("d", lash);
      g.children[1]!.setAttribute("opacity", String(lashOpacity));
    });
  }, []);
  const move = useCallback((time: number) => draw(ottoPose(time, working)), [draw, working]);
  const rest = useCallback(() => draw(OTTO_STILL), [draw]);
  useCreature(box, move, rest, slow);

  return (
    <svg ref={box} viewBox="0 0 512 512" aria-hidden className={cn("block shrink-0 overflow-visible", className)} data-testid="otto-avatar">
      <defs>
        {OTTO_EYES.map((eye, i) => (
          <g key={eye.x}>
            <clipPath id={`${id}eye${i}`}><ellipse cx={eye.x + eye.width / 2} cy={eye.y + eye.height / 2} rx={eye.width / 2} ry={eye.height / 2} /></clipPath>
            <linearGradient id={`${id}lid${i}`} gradientUnits="userSpaceOnUse" x1={0} x2={0} y1={eye.y} y2={eye.y + eye.height}>
              <stop stopColor={LIDS[i]![0]} /><stop offset="1" stopColor={LIDS[i]![1]} />
            </linearGradient>
          </g>
        ))}
      </defs>
      <g ref={figure}>
        <image href={ottoArt} width="512" height="512" />
        {OTTO_EYES.map((eye, i) => (
          <g key={eye.x} data-eye>
            <path fill={`url(#${id}lid${i})`} clipPath={`url(#${id}eye${i})`} />
            <path fill="none" stroke={LASH} strokeWidth="2.2" strokeLinecap="round" />
          </g>
        ))}
        <path ref={mouth} d={ottoMouth(OTTO_STILL.mouth)} fill="none" stroke={INK} strokeWidth="3.5" strokeLinecap="round" />
      </g>
    </svg>
  );
});
