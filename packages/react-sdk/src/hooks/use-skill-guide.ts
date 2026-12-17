import { useEffect, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";

export interface UseSkillGuideReturn {
  /** The guide (markdown) and its source; undefined until loaded (or when `enabled` is false). */
  data: { guide: string; source: string } | undefined;
  isLoading: boolean;
  error: Error | null;
}

/** How to write a skill: Anthropic's official skill-creator, adapted for Polpo (loaded when enabled). */
export function useSkillGuide(enabled = true): UseSkillGuideReturn {
  const { client } = usePolpoContext();
  const [state, setState] = useState<{ data?: { guide: string; source: string }; error: Error | null } | null>(null);
  useEffect(() => {
    if (!enabled || state?.data) return;
    let live = true;
    client.getSkillGuide().then(
      (data) => { if (live) setState({ data, error: null }); },
      (error: Error) => { if (live) setState({ error }); },
    );
    return () => { live = false; };
  }, [client, enabled, state?.data]);
  return { data: state?.data, isLoading: enabled && !state, error: state?.error ?? null };
}
