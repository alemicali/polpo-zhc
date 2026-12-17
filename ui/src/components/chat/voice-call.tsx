/**
 * Voice call mode of the chat (docs/chat-voice.md): the call button in the composer (agents whose
 * voiceCall is enabled) and the call bar above it. Spoken turns are ordinary turns of this chat,
 * sent with `voice: true`; their replies are spoken as they are written.
 */
import { Phone, PhoneOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { VoiceCall } from "@/hooks/use-voice-call";
import { cn } from "@/lib/utils";
import type { VoiceCallState } from "@/lib/voice-call";

const STATE_LABEL: Record<VoiceCallState, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  ended: "Call ended",
  error: "Call failed",
};

/** The call button of the composer. */
export function VoiceCallButton({ call, disabled }: { call: VoiceCall; disabled?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={call.active ? "End voice call" : "Voice call"}
          data-testid="voice-call-button"
          className={cn(
            "h-8 w-8 rounded-pill transition-all",
            call.active
              ? "bg-destructive/15 text-destructive hover:bg-destructive/25"
              : "text-muted-foreground hover:text-foreground hover:bg-accent",
          )}
          onClick={() => (call.active || call.state === "connecting" ? call.end() : void call.start())}
          disabled={disabled && !call.active}
        >
          {call.active ? <PhoneOff className="h-4 w-4" /> : <Phone className="h-4 w-4" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        {call.active ? "End voice call" : "Talk live (voice call)"}
      </TooltipContent>
    </Tooltip>
  );
}

/** The bar above the composer during a call: what is happening, what you are saying, the delay. */
export function VoiceCallBar({ call, name }: { call: VoiceCall; name: string }) {
  if (!call.active && call.state !== "connecting") return null;
  return (
    <div data-testid="voice-call-bar" className="mb-2 flex items-center gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
      <span
        aria-hidden
        className={cn(
          "h-2.5 w-2.5 shrink-0 rounded-pill",
          call.state === "speaking" ? "bg-primary animate-pulse" : call.state === "listening" ? "bg-primary/60" : "bg-muted-foreground/50 animate-pulse",
        )}
      />
      <span className="shrink-0 font-medium">{STATE_LABEL[call.state]}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {call.partial || (call.state === "listening" ? `Talk to ${name}` : "")}
      </span>
      {call.latencyMs !== null && (
        <span className="shrink-0 font-mono text-xs text-muted-foreground" title="From the end of what you said to the first word of the reply">
          {(call.latencyMs / 1000).toFixed(1)} s
        </span>
      )}
      <Button type="button" variant="ghost" size="sm" className="h-7 shrink-0 px-2" onClick={call.end}>
        <PhoneOff className="mr-1 h-3.5 w-3.5" /> End
      </Button>
    </div>
  );
}
