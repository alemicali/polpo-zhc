import { CHAT_PREVIEW_TOOLS } from "@polpo-ai/core/autonomy";

/**
 * Tools whose effect leaves the instance (a message to a person): in a chat a person confirms them
 * before they run — the autonomy policy's built-in rule seed-chat-message-preview (docs/autonomy.md).
 * Every other tool goes through the autonomy gate (src/autonomy/gate.ts).
 *
 * run_with_vault follows bash's policy: not gated (a command on the run's own computer, as the
 * runtime's own shell), and not read-only (the runtime never runs it in parallel).
 */
export const SIDE_EFFECT_GATED_TOOLS: ReadonlySet<string> = new Set(CHAT_PREVIEW_TOOLS);
