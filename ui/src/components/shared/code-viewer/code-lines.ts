/** Above this size or line count a file opens without highlighting ("Highlight anyway" turns it on). */
export const LARGE_FILE_BYTES = 256 * 1024;
export const LARGE_FILE_LINES = 5000;
/** Above this line count only the visible lines are rendered. */
export const VIRTUALIZE_LINES = 1500;

export function isLargeFile(content: string, lineCount: number): boolean {
  return content.length > LARGE_FILE_BYTES || lineCount > LARGE_FILE_LINES;
}

/** The file's lines (no trailing empty line for a final newline, CRLF tolerated). */
export function splitLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}
