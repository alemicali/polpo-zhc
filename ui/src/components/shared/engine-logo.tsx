/**
 * The official marks of engines, like the connectors' icons: a harness (Claude Code, Codex, OpenCode,
 * Polpo, CLI), a gateway (ChatGPT plan, Amazon Bedrock, Vercel AI Gateway, Cloudflare Workers AI…) and a
 * model maker (Anthropic, OpenAI, DeepSeek, Z.ai, Moonshot AI / Kimi, Mistral AI, Meta, xAI…).
 *
 * - EngineLogoGlyph: the bare mark, inline (badges, lines of text);
 * - EngineLogoTile: the mark on a tile, the connectors' icon tile (cards);
 * - ProfileLogos: a profile at a glance — its harness's tile, then its gateway's and its model maker's,
 *   overlapped; the sentence ("Codex on the ChatGPT plan with GPT-6.2 Sol") is its accessible name.
 *
 * Vectors come from generated/engine-logos.ts (simple-icons / @lobehub/icons, bundled). Black marks
 * (Anthropic, OpenAI, Vercel, Kimi…) take the text colour so they show in dark mode; the others keep
 * their brand colour, from that data (the same mechanism as BrandIcon). Unknown → a generic mark.
 */
import { Boxes, Plug, Terminal } from "lucide-react";
import { ENGINE_LOGO_VECTORS, type EngineLogoVectorKey } from "@/generated/engine-logos";
import { engineLogoTitle, type EngineLogo, type EngineLogoKey, type ProfileLogos as ProfileLogosInfo } from "@/lib/engine-logos";
import { cn } from "@/lib/utils";

export type EngineLogoSize = "xs" | "sm" | "md" | "lg";

const GLYPH: Record<EngineLogoSize, string> = { xs: "h-3 w-3", sm: "h-3.5 w-3.5", md: "h-4 w-4", lg: "h-5 w-5" };
const EMOJI: Record<EngineLogoSize, string> = { xs: "text-micro", sm: "text-xs", md: "text-sm", lg: "text-base" };
const TILE: Record<Exclude<EngineLogoSize, "xs">, { box: string; glyph: EngineLogoSize }> = {
  sm: { box: "h-7 w-7 rounded-md p-1.5", glyph: "sm" },
  md: { box: "h-9 w-9 rounded-lg p-2", glyph: "md" },
  lg: { box: "h-12 w-12 rounded-xl p-3", glyph: "lg" },
};

const asLogo = (logo: EngineLogo | EngineLogoKey): EngineLogo => (typeof logo === "string" ? { key: logo, title: engineLogoTitle(logo) } : logo);

export function EngineLogoGlyph({ logo, size = "sm", className, decorative = false }: {
  logo: EngineLogo | EngineLogoKey;
  size?: EngineLogoSize;
  className?: string;
  /** Hidden from assistive tech (the text next to it says it). */
  decorative?: boolean;
}) {
  const l = asLogo(logo);
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img" as const, "aria-label": l.title };
  const common = { ...a11y, "data-logo": l.key, "data-testid": "engine-logo" };
  const vector = l.key in ENGINE_LOGO_VECTORS ? ENGINE_LOGO_VECTORS[l.key as EngineLogoVectorKey] : undefined;
  if (vector) {
    return (
      <svg {...common} viewBox="0 0 24 24" className={cn("shrink-0", GLYPH[size], vector.mono && "fill-current", className)}>
        <path d={vector.path} fill={vector.mono ? undefined : vector.hex} fillRule={vector.evenOdd ? "evenodd" : undefined} />
      </svg>
    );
  }
  const box = cn("inline-flex shrink-0 items-center justify-center", GLYPH[size], className);
  // text marks are drawn by CSS (::before), so they never leak into the surrounding text
  const textMark = "before:content-[attr(data-glyph)]";
  if (l.key === "polpo") return <span {...common} title={l.title} data-glyph="🐙" className={cn(box, EMOJI[size], "leading-none", textMark)} />;
  if (l.key === "cli") return <span {...common} title={l.title} className={box}><Terminal className="h-full w-full" /></span>;
  if (l.key === "custom") return <span {...common} title={l.title} className={cn(box, "text-muted-foreground")}><Plug className="h-full w-full" /></span>;
  if (l.key === "thinking-machines") {
    // no public vector mark: its initials
    return <span {...common} title={l.title} data-glyph="TM" className={cn(box, "text-micro font-semibold tracking-tight", textMark)} />;
  }
  return <span {...common} title={l.title} className={cn(box, "text-muted-foreground")}><Boxes className="h-full w-full" /></span>;
}

/** The mark on a tile: the connectors' icon tile (ConnectorIcon), so engines and connectors look alike. */
export function EngineLogoTile({ logo, size = "md", className }: {
  logo: EngineLogo | EngineLogoKey;
  size?: Exclude<EngineLogoSize, "xs">;
  className?: string;
}) {
  const l = asLogo(logo);
  const t = TILE[size];
  return (
    <span className={cn("inline-flex shrink-0 items-center justify-center border border-border/50 bg-card text-foreground", t.box, className)}
      title={l.title} data-testid="engine-logo-tile" data-logo={l.key}>
      <EngineLogoGlyph logo={l} size={t.glyph} className="h-full w-full" />
    </span>
  );
}

/**
 * A profile's marks: harness, then gateway and model maker overlapped (the stack reads left to right
 * as the sentence does). `inline`: bare glyphs side by side (badges, picker previews).
 */
export function ProfileLogos({ logos, size = "md", inline = false, className }: {
  logos: ProfileLogosInfo;
  size?: Exclude<EngineLogoSize, "xs">;
  inline?: boolean;
  className?: string;
}) {
  const parts = [logos.harness, logos.gateway, logos.model].filter((x): x is EngineLogo => !!x);
  if (inline) {
    return (
      <span role="img" aria-label={logos.sentence} title={logos.sentence} data-testid="profile-logos"
        className={cn("inline-flex shrink-0 items-center gap-0.5", className)}>
        {parts.map((l, i) => <EngineLogoGlyph key={`${l.key}-${i}`} logo={l} size={size === "sm" ? "xs" : "sm"} decorative />)}
      </span>
    );
  }
  return (
    <span role="img" aria-label={logos.sentence} title={logos.sentence} data-testid="profile-logos"
      className={cn("inline-flex shrink-0 items-center -space-x-2", className)}>
      {parts.map((l, i) => (
        <EngineLogoTile key={`${l.key}-${i}`} logo={l} size={i === 0 ? size : size === "lg" ? "md" : "sm"}
          className={cn("ring-2 ring-card", i > 0 && "self-end")} />
      ))}
    </span>
  );
}
