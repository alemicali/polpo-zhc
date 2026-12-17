/**
 * One WhatsApp Business contact's model for the conversation views (the contact sheet in Settings and
 * the WhatsApp page): the conversation (live), the templates, thread control, the message being
 * replied to, and the operator's actions with a busy flag and toasts.
 */
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { useWaConversation, useWaTemplates, useWaThreadControl, type WaBusinessContact, type WaBusinessMessage } from "@polpo-ai/react";

export interface WaContactActionsFns {
  setOptIn: (waId: string, optIn: boolean, source?: string) => Promise<void>;
  setBlocked: (waId: string, blocked: boolean) => Promise<{ done: string[]; failed: Array<{ user: string; error: string }> }>;
  erase: (waId: string) => Promise<void>;
}

export function useWaContactModel(channel: string, contact: WaBusinessContact, fns: WaContactActionsFns) {
  const conv = useWaConversation(channel, contact.waId, 100);
  const { templates } = useWaTemplates(channel);
  const { threadControl } = useWaThreadControl(channel);
  const [replyTo, setReplyTo] = useState<WaBusinessMessage | undefined>();
  const [busy, setBusy] = useState(false);
  const { refetch } = conv;
  const c: WaBusinessContact = { ...contact, ...(conv.conversation?.contact ?? {}) };
  const win = conv.conversation?.window ?? contact.window ?? { open: false };
  const optedOut = conv.conversation?.optedOut ?? !!c.optOut;
  const blocked = !!c.blocked;
  const run = useCallback(async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(done);
      await refetch();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [refetch]);
  return { ...conv, channel, templates, threadControl, replyTo, setReplyTo, busy, run, c, win, optedOut, blocked, ...fns };
}

export type WaContactModel = ReturnType<typeof useWaContactModel>;
