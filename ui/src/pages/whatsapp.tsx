/**
 * WhatsApp Business: one page per number with everything about it, in tabs.
 *
 * - Conversations: who wrote, the chats (read and answer), each person's details and actions.
 * - Approvals: templates agents want to send, waiting for an OK.
 * - Templates, Profile & number, Chat start (welcome, QR codes, flows), Groups, Calls, Analytics.
 * - Connection: the link to Meta (secrets, webhook, deliveries, account updates, blocked people).
 *
 * Deep links: ?channel=<name>&tab=<tab>&chat=<waId> (a number not in the inbox opens a new conversation with it). The channel itself (who answers, limits) is set
 * in Settings → Channels; the same panels stay there too.
 */
import { useCallback } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Loader2, MessageSquareText, Settings2 } from "lucide-react";
import { useWaBusinessStatus, useWaContacts, type WaBusinessStatus } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/components/shared/page-header";
import { PageScroll } from "@/components/layout/page-scroll";
import { WaInbox } from "@/components/whatsapp/inbox";
import { WaBusinessLive, WaPendingApprovals } from "@/components/config/whatsapp-business-section";
import {
  WaAccountEventsList, WaAnalyticsPanel, WaAutomationEditor, WaBlockedList, WaCallingPanel, WaCoexistencePanel, WaCommercePanel,
  WaFlowsPanel, WaGroupsPanel, WaPhonePanel, WaProfileEditor, WaQrCodesPanel, WaTemplatesManager, WaUsernamePanel,
} from "@/components/config/whatsapp-business/manage";
import { waitingForReply } from "@/lib/whatsapp-inbox";
import { cn } from "@/lib/utils";

const TABS = ["conversations", "approvals", "templates", "profile", "start", "groups", "calls", "analytics", "connection"] as const;
type Tab = (typeof TABS)[number];

const STATE: Record<WaBusinessStatus["state"], { label: string; hint: string; className: string }> = {
  receiving: { label: "Receiving", hint: "Meta delivers messages to Polpo", className: "border-success/30 bg-success/10 text-success" },
  configured: { label: "Configured", hint: "Set up, nothing received yet: check the webhook in Connection", className: "border-info/30 bg-info/10 text-info" },
  "not-configured": { label: "Not configured", hint: "Secrets or ids missing: see Connection", className: "text-muted-foreground" },
};

function answeredByOf(s: WaBusinessStatus | undefined): string {
  if (!s) return "the agent";
  if (!s.inbound) return "nobody (incoming messages are off)";
  if (s.endpoint) return `the endpoint ${s.endpoint}`;
  if (s.agent) return s.agent;
  return s.audience === "operators" ? "Polpo (team number)" : "the agent";
}

/** What a tab is for, in one line above it. */
function Intro({ children }: { children: React.ReactNode }) {
  return <p className="max-w-prose text-caption text-muted-foreground">{children}</p>;
}

function Fact({ label, children, tone }: { label: string; children: React.ReactNode; tone?: "warning" | "success" }) {
  return (
    <div className="min-w-0">
      <p className="text-micro uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={cn("truncate text-sm font-medium tabular-nums", tone === "warning" && "text-warning", tone === "success" && "text-success")}>{children}</p>
    </div>
  );
}

/** The number at a glance: who it is, whether it works, who answers, what is waiting. */
function Overview({ s }: { s: WaBusinessStatus }) {
  const { contacts } = useWaContacts(s.channel, 200);
  const open = contacts.filter((c) => c.window?.open).length;
  const waiting = contacts.filter(waitingForReply).length;
  const state = STATE[s.state];
  return (
    <div className="rounded-lg border bg-card p-4" data-testid="wa-overview">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-base font-semibold">{s.phone?.verifiedName ?? s.channel}</span>
        <span className="font-mono text-caption text-muted-foreground">{s.phone?.displayPhoneNumber ?? (s.phoneNumberId ? `id ${s.phoneNumberId}` : "")}</span>
        <Badge variant="outline" className={cn("font-normal", state.className)} title={state.hint}>{state.label}</Badge>
        {s.phone?.qualityRating && <Badge variant="outline" className="font-normal" title="Meta's quality rating of the number">quality {s.phone.qualityRating.toLowerCase()}</Badge>}
        {s.phone?.messagingLimitTier && <Badge variant="outline" className="font-normal" title="How many people the number may write to first per day">{s.phone.messagingLimitTier}</Badge>}
      </div>
      {s.lastError && <p className="mt-1 text-caption text-destructive">Last problem: {s.lastError}</p>}
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Fact label="Answered by">{answeredByOf(s)}</Fact>
        <Fact label="Conversations">{contacts.length}</Fact>
        <Fact label="Window open" tone={open ? "success" : undefined}>{open}</Fact>
        <Fact label="Waiting for a reply" tone={waiting ? "warning" : undefined}>{waiting}</Fact>
        <Fact label="To approve" tone={s.pendingApprovals ? "warning" : undefined}>{s.pendingApprovals}</Fact>
        <Fact label="Templates today">{s.sentToday}/{s.limits.businessInitiatedPerDay}</Fact>
      </div>
    </div>
  );
}

function NoNumber() {
  return (
    <div className="rounded-lg border bg-card p-6 text-center" data-testid="wa-empty">
      <MessageSquareText className="mx-auto h-8 w-8 text-muted-foreground" />
      <p className="mt-2 text-sm font-medium">No WhatsApp Business number yet</p>
      <p className="mx-auto mt-1 max-w-md text-caption text-muted-foreground">
        Connect a number from Meta (WhatsApp Business Cloud API): customers write to it, an agent answers, and every conversation shows here.
      </p>
      <Button asChild size="sm" className="mt-3"><Link to="/config?section=channels">Add WhatsApp Business</Link></Button>
    </div>
  );
}

export function WhatsAppPage() {
  const { channels, isLoading, error } = useWaBusinessStatus();
  const [params, setParams] = useSearchParams();
  const channel = channels.find((c) => c.channel === params.get("channel"))?.channel ?? channels[0]?.channel;
  const s = channels.find((c) => c.channel === channel);
  const tab: Tab = (TABS as readonly string[]).includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : "conversations";
  const chat = params.get("chat");
  const set = useCallback((patch: Record<string, string | null>) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) { if (v === null) next.delete(k); else next.set(k, v); }
      return next;
    }, { replace: true });
  }, [setParams]);

  return (
    <PageScroll className="gap-4 p-4 sm:p-6">
      <PageHeader title="WhatsApp" icon={MessageSquareText}
        description="Your WhatsApp Business numbers: the conversations with your customers, what is waiting for you, and everything about the number."
        actions={(
          <>
            {channels.length > 1 && (
              <Select value={channel} onValueChange={(v) => set({ channel: v, chat: null })}>
                <SelectTrigger className="h-8 w-48 text-xs" aria-label="Number"><SelectValue /></SelectTrigger>
                <SelectContent>{channels.map((c) => <SelectItem key={c.channel} value={c.channel}>{c.phone?.verifiedName ?? c.channel}{c.phone?.displayPhoneNumber ? ` · ${c.phone.displayPhoneNumber}` : ""}</SelectItem>)}</SelectContent>
              </Select>
            )}
            {channel && (
              <Button asChild size="sm" variant="outline" className="h-8 gap-1 text-xs">
                <Link to={`/config?section=channels&channel=${encodeURIComponent(channel)}`}><Settings2 className="h-3.5 w-3.5" /> Channel settings</Link>
              </Button>
            )}
          </>
        )} />

      {isLoading && channels.length === 0 && <div className="flex items-center gap-2 text-caption text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</div>}
      {error && channels.length === 0 && <p className="text-caption text-destructive">{error.message}</p>}
      {!isLoading && !error && channels.length === 0 && <NoNumber />}

      {s && channel && (
        <>
          <Overview s={s} />
          <Tabs value={tab} onValueChange={(v) => set({ tab: v === "conversations" ? null : v })} className="gap-3">
            <div className="-mx-1 overflow-x-auto px-1">
              <TabsList className="w-max">
                <TabsTrigger value="conversations" className="text-xs">Conversations</TabsTrigger>
                <TabsTrigger value="approvals" className="gap-1 text-xs">
                  Approvals{s.pendingApprovals > 0 && <Badge className="h-4 px-1 text-micro">{s.pendingApprovals}</Badge>}
                </TabsTrigger>
                <TabsTrigger value="templates" className="text-xs">Templates</TabsTrigger>
                <TabsTrigger value="profile" className="text-xs">Profile & number</TabsTrigger>
                <TabsTrigger value="start" className="text-xs">Chat start</TabsTrigger>
                <TabsTrigger value="groups" className="text-xs">Groups</TabsTrigger>
                <TabsTrigger value="calls" className="text-xs">Calls</TabsTrigger>
                <TabsTrigger value="analytics" className="text-xs">Analytics</TabsTrigger>
                <TabsTrigger value="connection" className="text-xs">Connection</TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="conversations" className="space-y-2">
              <Intro>Everyone who wrote to the number, latest first. Open a chat to read it and answer: free text within 24 hours of their last message (green dot), a template after. New writes first to a number that is not here yet.</Intro>
              <WaInbox key={channel} channel={channel} answeredBy={answeredByOf(s)} directSend={!!s.capabilities?.directSend}
                selected={chat} onSelect={(waId) => set({ chat: waId })} />
            </TabsContent>
            <TabsContent value="approvals" className="space-y-3">
              <Intro>Messages agents want to send outside a conversation (templates are paid and need an OK): approve to send, reject with a reason.</Intro>
              <WaPendingApprovals channel={channel} />
            </TabsContent>
            <TabsContent value="templates" className="space-y-3">
              <Intro>Message templates, reviewed by Meta: the only way to write first, or after 24 hours. Create, edit and delete them; status and quality come from Meta.</Intro>
              <WaTemplatesManager channel={channel} />
            </TabsContent>
            <TabsContent value="profile" className="space-y-4">
              <Intro>What people see of the business, and the number's health: profile and photo, username, the WhatsApp Business app on the same number, the shop, quality and limits.</Intro>
              <WaProfileEditor channel={channel} canUploadPhoto={!!s.capabilities?.profilePhoto} />
              <WaUsernamePanel channel={channel} />
              <WaCoexistencePanel channel={channel} />
              <WaCommercePanel channel={channel} directSend={!!s.capabilities?.directSend} />
              <WaPhonePanel channel={channel} status={s} />
            </TabsContent>
            <TabsContent value="start" className="space-y-4">
              <Intro>How chats begin: the suggested first messages and commands, QR codes and links that open a chat, and WhatsApp Flows (forms inside the chat).</Intro>
              <WaAutomationEditor channel={channel} />
              <WaQrCodesPanel channel={channel} />
              <WaFlowsPanel channel={channel} />
            </TabsContent>
            <TabsContent value="groups" className="space-y-3">
              <Intro>WhatsApp groups the business created: members, invite links, join requests.</Intro>
              <WaGroupsPanel channel={channel} />
            </TabsContent>
            <TabsContent value="calls" className="space-y-3">
              <Intro>WhatsApp voice calls on the number: whether people can call, call permissions, and the calls.</Intro>
              <WaCallingPanel channel={channel} />
            </TabsContent>
            <TabsContent value="analytics" className="space-y-3">
              <Intro>Meta's numbers for the account: messages sent and delivered, conversations and their cost, templates.</Intro>
              <WaAnalyticsPanel channel={channel} />
            </TabsContent>
            <TabsContent value="connection" className="space-y-5">
              <Intro>The link to Meta: secrets (kept in the vault), the webhook address Meta calls, the deliveries received, and Meta's updates about the account. Who answers and the daily limits are in the channel settings.</Intro>
              <WaBusinessLive channel={channel} />
              <div className="space-y-2">
                <p className="text-xs font-semibold">Account updates from Meta</p>
                <WaAccountEventsList channel={channel} />
              </div>
              <div className="space-y-2">
                <p className="text-xs font-semibold">Blocked people</p>
                <WaBlockedList channel={channel} />
              </div>
            </TabsContent>
          </Tabs>
        </>
      )}
    </PageScroll>
  );
}
