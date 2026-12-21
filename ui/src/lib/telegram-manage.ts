/** The dashboard's "Manage the chat" form → a Telegram manage action (POST /telegram/manage). */
// through @polpo-ai/react: the UI image (ui/Dockerfile) installs only the UI's own dependencies
import type { TelegramManageAction } from "@polpo-ai/react";

export type ManageKind = TelegramManageAction["action"];

export const MANAGE_KINDS: Array<[ManageKind, string]> = [
  ["edit", "Edit a message"], ["delete", "Delete a message"], ["pin", "Pin a message"], ["unpin", "Unpin"],
  ["topic_create", "New topic"], ["topic_rename", "Rename a topic"], ["topic_icon", "Topic icon"], ["topic_close", "Close a topic"],
  ["topic_reopen", "Reopen a topic"], ["topic_delete", "Delete a topic"],
];

/** Which fields the form shows for an action. */
export function manageFields(kind: ManageKind): { message: "required" | "optional" | false; text: boolean; topic: boolean; name: boolean; icon: boolean; silent: boolean } {
  return {
    message: kind === "unpin" ? "optional" : ["edit", "delete", "pin"].includes(kind) ? "required" : false,
    text: kind === "edit",
    topic: kind.startsWith("topic_") && kind !== "topic_create",
    name: kind === "topic_create" || kind === "topic_rename",
    icon: kind === "topic_create" || kind === "topic_icon",
    silent: kind === "pin",
  };
}

/** Deleting a message or a topic cannot be undone: the form asks again. */
export const manageIsDestructive = (kind: ManageKind) => kind === "delete" || kind === "topic_delete";

const positive = (v: string | undefined, what: string): number => {
  const n = Number(v?.trim());
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${what}: a number`);
  return n;
};

export function composeManage(kind: ManageKind, f: Record<string, string>): TelegramManageAction {
  const name = () => {
    const n = f.name?.trim();
    if (!n) throw new Error("Write the topic's name");
    return n;
  };
  switch (kind) {
    case "edit": {
      const text = f.text?.trim();
      if (!text) throw new Error("Write the new text");
      return { action: "edit", messageId: positive(f.messageId, "Message id"), text };
    }
    case "delete": return { action: "delete", messageId: positive(f.messageId, "Message id") };
    case "pin": return { action: "pin", messageId: positive(f.messageId, "Message id"), ...(f.silent === "1" ? { silent: true } : {}) };
    case "unpin": return { action: "unpin", ...(f.messageId?.trim() ? { messageId: positive(f.messageId, "Message id") } : {}) };
    case "topic_create": return { action: "topic_create", name: name(), ...(f.icon?.trim() ? { icon: f.icon.trim() } : {}) };
    case "topic_rename": return { action: "topic_rename", topic: positive(f.topic, "Topic"), name: name() };
    case "topic_icon": {
      const icon = f.icon?.trim();
      if (!icon) throw new Error("Pick the icon (an emoji)");
      return { action: "topic_icon", topic: positive(f.topic, "Topic"), icon };
    }
    default: return { action: kind, topic: positive(f.topic, "Topic") };
  }
}
