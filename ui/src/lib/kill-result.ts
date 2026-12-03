/** The toast after a kill: which tasks went with it, or stayed pending. */
export function killResultMessage(r: { cascaded?: Array<{ title: string }>; waiting?: Array<{ title: string }> } | undefined): string {
  const names = (list: Array<{ title: string }>) => list.slice(0, 5).map((t) => `"${t.title}"`).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
  if (r?.cascaded?.length) return `Task stopped (cancelled, not failed), with ${r.cascaded.length} that depended on it: ${names(r.cascaded)}`;
  if (r?.waiting?.length) return `Task stopped (cancelled, not failed). Its dependents stay pending: ${names(r.waiting)}`;
  return "Task stopped: cancelled, not failed";
}
