/**
 * A small RFC 4180 parser for the CSV / TSV table preview: quoted fields, doubled quotes, newlines
 * inside quotes, CRLF. Stops after `maxRows` rows so a huge file never blocks the page.
 */
export interface ParsedTable {
  rows: string[][];
  /** True when the file has more rows than were parsed. */
  truncated: boolean;
}

export function parseDelimited(text: string, delimiter: "," | "\t" | ";", maxRows = 2000): ParsedTable {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "") { quoted = true; i++; continue; }
    if (ch === delimiter) { row.push(field); field = ""; i++; continue; }
    if (ch === "\n" || ch === "\r") {
      row.push(field); field = "";
      rows.push(row); row = [];
      if (ch === "\r" && text[i + 1] === "\n") i++;
      i++;
      if (rows.length >= maxRows) return { rows, truncated: i < n };
      continue;
    }
    field += ch; i++;
  }
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return { rows, truncated: false };
}

/** The delimiter of a .csv: comma unless the first line has more semicolons (European exports). */
export function guessCsvDelimiter(text: string): "," | ";" {
  const nl = text.indexOf("\n");
  const first = text.slice(0, nl < 0 ? 4096 : nl);
  const count = (c: string) => first.split(c).length - 1;
  return count(";") > count(",") ? ";" : ",";
}
