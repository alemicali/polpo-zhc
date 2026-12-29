/**
 * Read an OpenAI-style completion stream (SSE chunks) into the shape of a non-streamed completion:
 * the text, the finish reason and the extras of the final choice (open_file, ask_user…), calling
 * `onText` with each delta as it arrives. `paragraphs`: the text written before and after a tool
 * call stays apart, as in the non-streamed answer (the deltas alone glue them together).
 */
export async function readCompletionStream(
  body: ReadableStream<Uint8Array>,
  onText: (delta: string) => void,
  opts: { paragraphs?: boolean } = {},
): Promise<{ choices: Array<{ message: { content: string }; finish_reason?: string; [k: string]: unknown }>; error?: { message?: string } }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let text = "";
  /** A tool was called after the text so far. */
  let afterTool = false;
  let finish: string | undefined;
  let extras: Record<string, unknown> = {};
  let error: string | undefined;
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null; [k: string]: unknown }>; error?: { message?: string } | string };
      if (chunk.error) error = typeof chunk.error === "string" ? chunk.error : chunk.error.message ?? "Error";
      const c = chunk.choices?.[0];
      if (c?.tool_call) afterTool = true;
      if (c?.delta?.content) {
        let delta = c.delta.content;
        if (opts.paragraphs && afterTool && text.trim() && !/^\n/.test(delta) && !/\n$/.test(text)) delta = `\n\n${delta}`;
        afterTool = false;
        text += delta;
        try { onText(delta); } catch { /* a listener's problem */ }
      }
      if (c?.finish_reason) {
        finish = c.finish_reason;
        const { index: _i, delta: _d, finish_reason: _f, ...rest } = c;
        extras = { ...extras, ...rest };
      }
    } catch { /* not JSON: skip */ }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, nl).trim()); buf = buf.slice(nl + 1); }
  }
  if (buf.trim()) handle(buf.trim());
  return { choices: [{ message: { content: text }, ...(finish ? { finish_reason: finish } : {}), ...extras }], ...(error ? { error: { message: error } } : {}) };
}
