export interface ContextModelLimits {
  contextWindow?: number;
  maxTokens?: number;
}

export interface ContextBudget {
  hardLimit: number;
  softLimit: number;
  targetTokens: number;
  keepRecentTokens: number;
}

export interface ContextMessageLike {
  role: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface ContextEstimateInput {
  systemPrompt?: string;
  messages: ContextMessageLike[];
  tools?: unknown[];
}

const DEFAULT_CONTEXT_WINDOW = 200_000;
const CHARS_PER_TOKEN = 3;

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "[unserializable]";
  }
}

function compactText(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value : safeStringify(value);
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= limit) return normalized;
  const edge = Math.max(120, Math.floor((limit - 40) / 2));
  return `${normalized.slice(0, edge)} ... [truncated] ... ${normalized.slice(-edge)}`;
}

/**
 * What an image costs in the prompt. Providers bill images by their pixels, not by their bytes
 * (Claude: about width×height/750, at most ~1,600 tokens once scaled to 1,568 px; OpenAI and Gemini
 * less), so an image counts as this many tokens whatever the size of its base64 data. Counting the
 * base64 as text made a photo of a few MB look like a million tokens: the compactor then shortened
 * the message and the model received the text "[image]" instead of the picture.
 */
export const IMAGE_TOKEN_ESTIMATE = 1_600;

const DATA_URL_RE = /^data:[^;,]+;base64,/;

/** Whether a content part is an image (pi-ai `image` or OpenAI `image_url`). */
export function isImagePart(part: unknown): boolean {
  const type = (part as { type?: unknown } | null)?.type;
  return type === "image" || type === "image_url";
}

/** Length of a value as JSON with each image's data left out, and how many images it holds. */
function measureWithoutImageData(value: unknown): { chars: number; images: number } {
  let images = 0;
  let text: string;
  try {
    text = JSON.stringify(value, (_key, part: unknown) => {
      if (part && typeof part === "object" && !Array.isArray(part) && isImagePart(part)) {
        images += 1;
        return { type: (part as { type: string }).type };
      }
      if (typeof part === "string" && part.length > 1_000 && DATA_URL_RE.test(part)) {
        images += 1;
        return "[data url]";
      }
      return part;
    }) ?? "";
  } catch {
    text = "[unserializable]";
  }
  return { chars: text.length, images };
}

export function estimateMessageTokens(message: ContextMessageLike): number {
  const { chars, images } = measureWithoutImageData(message);
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE;
}

export function estimateContextTokens(input: ContextEstimateInput): number {
  let chars = input.systemPrompt?.length ?? 0;
  let images = 0;
  for (const message of input.messages) {
    const measured = measureWithoutImageData(message);
    chars += measured.chars;
    images += measured.images;
  }
  chars += images * IMAGE_TOKEN_ESTIMATE * CHARS_PER_TOKEN;
  if (input.tools?.length) {
    for (const tool of input.tools) {
      if (tool && typeof tool === "object") {
        const { execute: _execute, ...definition } = tool as Record<string, unknown>;
        chars += safeStringify(definition).length;
      } else {
        chars += safeStringify(tool).length;
      }
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function contextBudgetForModel(
  model: ContextModelLimits,
  overrides: { reserveTokens?: number; keepRecentTokens?: number } = {},
): ContextBudget {
  const hardLimit = Math.max(16_384, model.contextWindow ?? DEFAULT_CONTEXT_WINDOW);
  const configuredOutput = Math.max(0, model.maxTokens ?? 0);
  const outputReserve = Math.min(
    overrides.reserveTokens && overrides.reserveTokens > 0 ? overrides.reserveTokens : Math.max(16_384, configuredOutput),
    Math.floor(hardLimit * 0.25),
  );
  const softLimit = Math.min(
    hardLimit - outputReserve,
    Math.floor(hardLimit * 0.8),
  );
  return {
    hardLimit,
    softLimit,
    targetTokens: Math.floor(hardLimit * 0.5),
    keepRecentTokens: overrides.keepRecentTokens && overrides.keepRecentTokens > 0
      ? Math.min(overrides.keepRecentTokens, Math.floor(hardLimit * 0.5))
      : Math.min(100_000, Math.floor(hardLimit * 0.2)),
  };
}

/**
 * Select the first message retained after compaction. Tool results are kept
 * with the assistant message that produced their tool call.
 */
export function selectCompactionCut(messages: ContextMessageLike[], keepRecentTokens: number): number {
  if (messages.length < 2) return 0;
  let tokens = 0;
  let cut = messages.length - 1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    tokens += estimateMessageTokens(messages[index]);
    cut = index;
    if (tokens >= keepRecentTokens) break;
  }

  while (cut > 0 && messages[cut]?.role === "toolResult") cut -= 1;
  return Math.min(Math.max(1, cut), messages.length - 1);
}

export function compactContextMessages(
  messages: ContextMessageLike[],
  cutIndex: number,
  summary: string,
): ContextMessageLike[] {
  if (cutIndex <= 0 || cutIndex >= messages.length) return [...messages];
  return [
    {
      role: "user",
      content: `[Context checkpoint: earlier conversation compacted]\n\n${summary.trim()}\n\n[End context checkpoint]`,
      timestamp: Date.now(),
    },
    ...messages.slice(cutIndex),
  ];
}

/**
 * Build a bounded, provider-independent checkpoint. It deliberately retains
 * both ends of large tool results because errors and final summaries commonly
 * live at the end of command output.
 */
export function summarizeContextMessages(
  messages: ContextMessageLike[],
  maxChars = 24_000,
): string {
  if (messages.length === 0) return "No earlier messages.";
  const perMessage = Math.max(120, Math.min(2_000, Math.floor(maxChars / messages.length) - 80));
  const lines: string[] = [];
  let used = 0;

  // Newest first: when the budget runs out, the oldest messages are the ones left out (the
  // ones closest to the retained context matter most for continuing the work).
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const tool = typeof message.toolName === "string" ? ` (${message.toolName})` : "";
    const line = `- ${message.role}${tool}: ${compactText(message.content, perMessage)}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  lines.reverse();

  const omitted = messages.length - lines.length;
  if (omitted > 0) lines.unshift(`- ${omitted} earlier messages omitted from this checkpoint.`);
  return lines.join("\n");
}
