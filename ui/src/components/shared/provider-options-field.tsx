/**
 * OpenCode's providerOptions as JSON (settings.harnesses.opencode.providerOptions and an agent's
 * engine.openCode.providerOptions): the model's AI SDK providerOptions, sent on every request
 * (Vercel AI Gateway: { "gateway": { "only": ["moonshotai"] } }). The text is kept while it is not
 * valid JSON; a JSON object (or nothing) goes to onChange. The server refuses secrets and sizes.
 */
import { useEffect, useState } from "react";
import { Textarea } from "@/components/ui/textarea";
import { PROVIDER_OPTIONS_EXAMPLE as EXAMPLE, parseProviderOptionsText } from "@/lib/provider-options";

const show = (v: Record<string, unknown> | undefined) => (v ? JSON.stringify(v, null, 2) : "");

export function ProviderOptionsField({ value, onChange, label = "Provider options (JSON)", className, testId }: {
  value: Record<string, unknown> | undefined;
  onChange: (v: Record<string, unknown> | undefined) => void;
  label?: string;
  className?: string;
  testId?: string;
}) {
  const [text, setText] = useState(() => show(value));
  const [error, setError] = useState<string | undefined>();
  // a new value from outside (another agent, a reload) replaces the text, unless the text is being
  // edited (not valid yet) or already says the same
  useEffect(() => {
    const parsed = parseProviderOptionsText(text);
    if (parsed.error || JSON.stringify(parsed.value) === JSON.stringify(value)) return;
    setText(show(value));
    setError(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(value)]);
  return (
    <label className={`block space-y-1 ${className ?? ""}`}>
      <span className="text-muted-foreground">{label}</span>
      <Textarea
        className="min-h-12 font-mono text-xs md:text-xs"
        spellCheck={false}
        placeholder={EXAMPLE}
        value={text}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        data-testid={testId}
        onChange={(e) => {
          const t = e.target.value;
          setText(t);
          const parsed = parseProviderOptionsText(t);
          setError(parsed.error);
          if (!parsed.error) onChange(parsed.value);
        }}
      />
      {error
        ? <span className="block text-caption text-destructive" role="alert">{error}</span>
        : <span className="block text-caption text-muted-foreground">
          The model's AI SDK providerOptions, sent by OpenCode on every request. Vercel AI Gateway: {"{ \"gateway\": { \"only\": [...], \"order\": [...] } }"}. No keys or BYOK credentials here.
        </span>}
    </label>
  );
}
