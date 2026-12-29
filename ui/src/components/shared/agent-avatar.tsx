import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import { HoverCard, HoverCardTrigger, HoverCardContent } from "@/components/ui/hover-card";
import { JellyAvatar } from "@/components/shared/jelly-avatar";
import { OttoAvatar } from "@/components/shared/otto-avatar";
import { cn } from "@/lib/utils";
import { config } from "@/lib/config";
import { useAgentColor } from "@/lib/agent-colors";
import { useAgentFace } from "@/lib/agent-faces";

const base = config.baseUrl || "";

/** Resolve an avatar path (relative to project root) into a serveable URL. */
function avatarUrl(avatarPath: string): string {
  return `${base}/api/v1/files/read?path=${encodeURIComponent(avatarPath)}`;
}

export type AvatarSize = "2xs" | "xs" | "sm" | "md" | "lg" | "xl";

/** The box, and the initials shown while a picture loads (0.4 of it). */
const sizeMap: Record<AvatarSize, { box: string; text: string }> = {
  /** inline, one text line tall: next to a name in a list row */
  "2xs": { box: "size-4", text: "text-micro" },
  xs: { box: "size-5", text: "text-micro" },
  sm: { box: "size-6", text: "text-micro" },
  md: { box: "size-8", text: "text-xs" },
  lg: { box: "size-10", text: "text-sm" },
  xl: { box: "size-14", text: "text-xl" },
};

/** "Nina Rossi" → "NR", "foreman" → "F". */
function initialsOf(name: string): string {
  return name.split(/[\s\-_]+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]).join("").toUpperCase();
}

/**
 * An agent's avatar, the same on every screen and in the iPhone app: its picture in a circle (the
 * initials while it loads, or when it cannot), else its jelly creature in its colour. The
 * orchestrator is Otto, its octopus.
 */
export function AgentAvatar({
  avatar,
  name,
  size = "md",
  className,
  color,
  working = false,
  orchestrator = false,
}: {
  /** Path from agent.identity.avatar; default: the one of the agent named `name`. */
  avatar?: string;
  /** The agent's name, best the technical one: the creature and its colour come from it. */
  name?: string;
  size?: AvatarSize;
  className?: string;
  /** The agent's colour (identity.color: "agent3"); default: the one it chose, else by its name. */
  color?: unknown;
  /** It is running something now: the creature bounces, and a dot says so. */
  working?: boolean;
  /** Polpo itself, whatever it is called here (a name that is no agent's also finds it). */
  orchestrator?: boolean;
}) {
  const face = useAgentFace()(name ?? "");
  const tone = useAgentColor(face.name, color);
  const s = sizeMap[size];
  const picture = orchestrator ? undefined : avatar ?? face.avatar;

  if (!picture) {
    const slow = size === "2xs" || size === "xs";
    const figure = orchestrator || face.orchestrator
      ? <OttoAvatar working={working} slow={slow} className={s.box} />
      : <JellyAvatar name={face.name} working={working} slow={slow} className={cn(s.box, tone.text)} />;
    return (
      // the creature stands on its own: no disc, no ring around it
      <span className={cn("relative inline-flex shrink-0", className, "bg-transparent ring-0")} data-slot="agent-avatar">
        {figure}
        {working && <WorkingDot />}
      </span>
    );
  }

  const url = avatarUrl(picture);
  const label = face.label || "Agent";
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>
        <span className={cn("relative inline-flex shrink-0 rounded-avatar", className, working && "ring-2 ring-info ring-offset-2 ring-offset-background")} data-slot="agent-avatar">
          <Avatar className={cn(s.box, "rounded-avatar")}>
            <AvatarImage src={url} alt={label} className="object-cover" />
            <AvatarFallback className={cn("rounded-avatar bg-muted font-semibold text-muted-foreground select-none", s.text)}>
              {initialsOf(label)}
            </AvatarFallback>
          </Avatar>
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        className="w-auto p-1.5 rounded-xl"
      >
        <img
          src={url}
          alt={label}
          className="rounded-lg w-48 h-48 object-cover"
        />
        <p className="text-xs text-center text-muted-foreground mt-1.5 font-medium">{label}</p>
      </HoverCardContent>
    </HoverCard>
  );
}

function WorkingDot() {
  return <span aria-hidden className="absolute bottom-0 right-0 size-[26%] rounded-pill border border-background bg-info" data-testid="agent-working-dot" />;
}
