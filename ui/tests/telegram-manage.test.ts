import { describe, expect, it } from "vitest";
import { composeManage, manageFields, manageIsDestructive } from "@/lib/telegram-manage";

describe("Telegram manage form", () => {
  it("builds each action and checks its fields", () => {
    expect(composeManage("edit", { messageId: "4", text: " Ciao " })).toEqual({ action: "edit", messageId: 4, text: "Ciao" });
    expect(composeManage("pin", { messageId: "4", silent: "1" })).toEqual({ action: "pin", messageId: 4, silent: true });
    expect(composeManage("unpin", {})).toEqual({ action: "unpin" });
    expect(composeManage("topic_rename", { topic: "9", name: "Ordini" })).toEqual({ action: "topic_rename", topic: 9, name: "Ordini" });
    expect(composeManage("topic_reopen", { topic: "9" })).toEqual({ action: "topic_reopen", topic: 9 });
    expect(composeManage("topic_icon", { topic: "11", icon: " 🔧 " })).toEqual({ action: "topic_icon", topic: 11, icon: "🔧" });
    expect(composeManage("topic_create", { name: "3D", icon: "⚙️" })).toEqual({ action: "topic_create", name: "3D", icon: "⚙️" });
    expect(() => composeManage("delete", { messageId: "x" })).toThrow(/Message id/);
    expect(() => composeManage("topic_create", {})).toThrow(/name/);
  });

  it("shows the right fields and asks again before deleting", () => {
    expect(manageFields("unpin").message).toBe("optional");
    expect(manageFields("topic_close")).toMatchObject({ topic: true, name: false, message: false });
    expect(manageIsDestructive("topic_delete")).toBe(true);
    expect(manageIsDestructive("pin")).toBe(false);
  });
});
