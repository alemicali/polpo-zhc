import { describe, expect, it } from "vitest";
import { actionTitle, describeToolCall, plainAskReason } from "@polpo-ai/core/autonomy";

describe("an action in plain words", () => {
  const label = (n: string) => ({ casa: "Atlas", whatsapp: "WhatsApp" }[n] ?? n);
  it("names the agents as people know them and says what the call does", () => {
    expect(actionTitle("Atlas", "message_agent", { agent: "whatsapp", message: "…" }, label)).toBe("Atlas wants to message the agent WhatsApp");
    expect(describeToolCall("email_send", { to: "anna@example.com" })).toBe("send an email to anna@example.com");
    expect(describeToolCall("gmail_send", { to: "a@b.it" })).toBe("send a gmail message to a@b.it");
    expect(describeToolCall("bash", { command: "rm -rf x" })).toBe("run a command");
    expect(describeToolCall("mcp__etsy__update_listing", {})).toBe("use update listing on etsy");
    expect(describeToolCall("browser_click", {})).toBe("click in the browser");
    expect(actionTitle(undefined, "some_tool")).toBe("An agent wants to use some tool");
  });
  it("tells why it asks without the policy's jargon", () => {
    expect(plainAskReason('outside the intent "Send Enzo two messages": message_agent is not one of the intent\'s tools'))
      .toBe("It goes beyond the plan you approved («Send Enzo two messages»).");
    expect(plainAskReason("Agent rule ask-send: ask")).toBe("Agent rule ask-send: ask");
    expect(plainAskReason(undefined)).toBeUndefined();
  });
});
