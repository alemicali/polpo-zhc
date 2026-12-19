/**
 * The chat history — one component for every place it shows: the drill-in sidebar's Chat
 * level, the chat page's thread column (classic layout and the mobile overlay) and the compact
 * chat. Clean like the claude.ai sidebar: everything flat on the surface it sits on (no card, no
 * border box), separated only by spacing and small muted labels.
 *
 *   New chat            (+ a small menu: new chat with an agent, new group)
 *   Search              (title or agent; "/" while the history has focus)
 *   Pinned              (the thread's `starred` flag)
 *   Groups              (multi-agent rooms; hidden when there are none)
 *   Recents ⚙           the View menu: group by date (Today, Yesterday, Previous 7 days,
 *                       Previous 30 days, months), agent (one collapsible section each, the
 *                       orchestrator first), channel, status, the person's own groups or none;
 *                       sort by most recent, name or the person's own order (drag a row, or
 *                       Move up / Move down); filter by channel, agent, status and kind (direct
 *                       or channel groups). Kept in the person's preferences (every device).
 *
 * Rows: one line; on hover or focus a ⋯ menu (Pin/Unpin, Rename, Move to group, Move up/down,
 * Delete with confirm), the same actions on right-click; rows drag to a new place or group. Keyboard: ↑/↓ (Home/End) move between rows, Enter opens, Delete asks
 * to delete, "/" goes to the search. No global shortcut: Ctrl/⌘+K belongs to the dashboard's
 * search.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownRight,
  Folder,
  FolderMinus,
  FolderPlus,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Search,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  UsersRound,
  X,
} from "lucide-react";
import { useAgents } from "@polpo-ai/react";
import type { AgentConfig } from "@polpo-ai/react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { useOrchestratorName } from "@/lib/orchestrator-name";
import { cn } from "@/lib/utils";
import {
  ORCHESTRATOR_KEY,
  WEB_CHANNEL,
  agentKeyOf,
  applyFilters,
  channelKeyOf,
  channelLabel,
  filterSessions,
  groupByAgent,
  groupByChannel,
  groupByDate,
  groupByStatus,
  pinnedOf,
  sortSessions,
  groupByCustom,
  UNGROUPED_KEY,
  splitCheckRuns,
  unpinnedOf,
  type HistorySection,
  type HistorySession,
} from "@/lib/chat-history";
import {
  clearChatHistoryFilters,
  createChatGroup,
  deleteChatGroup,
  moveChat,
  moveChatGroupBy,
  renameChatGroup,
  setChatGroup,
  setChatHistoryView,
  useChatHistoryView,
  viewHasFilters,
  type ChatGroup,
  type ChatHistoryGroup,
  type ChatHistoryKind,
  type ChatHistorySort,
  type ChatHistoryView,
} from "@/hooks/use-chat-history-organize";
import { NewChatMenu } from "@/components/groups/new-chat-menu";
import { ORCHESTRATOR_MEMBER_ID } from "@/lib/rooms-api";
import { historyStyles, type HistoryStyles, type HistorySurface } from "./history-styles";

/** Rows rendered at first in "By chat"; scrolling to the end renders the next page. */
export const HISTORY_PAGE_SIZE = 50;
/** Chats shown per agent before "Show N more" (the open one always stays visible). */
const AGENT_PREVIEW = 5;

export interface ChatHistoryListProps {
  sessions: HistorySession[];
  activeSessionId: string | null;
  /** Threads receiving a reply right now (a dot on the row). */
  streamingSessionIds: readonly string[];
  onSelect: (id: string) => void;
  /** A new chat, with an agent when given (none: the orchestrator). */
  onNew: (agent?: string) => void;
  /** The New group dialog, preselecting the agent when given. */
  onNewGroup: (agent?: string) => void;
  /** files: also delete its attachments and the images it made (the dialog's checkbox, on by default). */
  onDelete: (id: string, opts?: { files?: boolean }) => void;
  onRename: (id: string, currentTitle: string) => void;
  /** Pin or unpin (the API's `starred`). */
  onTogglePin: (id: string, pinned: boolean) => void;
  /** The Groups section, given the search (GroupSidebarSection). */
  renderGroups?: (query: string) => ReactNode;
  surface: HistorySurface;
  /** A close control next to New chat (the chat page's column). */
  onClose?: () => void;
  /** Classes for the close control (e.g. only below lg). */
  closeClassName?: string;
  /** The clock for the time buckets (tests). */
  now?: Date;
}

/** An agent's avatar in a row: decorative (the row names the agent), out of the accessible name. */
function RowAvatar(props: ComponentProps<typeof AgentAvatar>) {
  return (
    <span aria-hidden className="flex shrink-0">
      <AgentAvatar {...props} />
    </span>
  );
}

function OrchestratorMark({ className }: { className?: string }) {
  return <span aria-hidden className={cn("flex shrink-0 items-center justify-center leading-none", className)}>🐙</span>;
}

// ── a chat row ──

/** What a row can do in the person's own order and groups. */
interface RowOrganize {
  groups: ChatGroup[];
  /** The group the chat is in. */
  groupId?: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (delta: -1 | 1) => void;
  onSetGroup: (groupId: string | null) => void;
  onNewGroup: () => void;
  /** Drag and drop: a row is dropped before the one it is dropped on. */
  dragging: boolean;
  dropBefore: boolean;
  onDragStart: (event: ReactDragEvent) => void;
  onDragOver: (event: ReactDragEvent) => void;
  onDrop: (event: ReactDragEvent) => void;
  onDragEnd: () => void;
}

const MENU_PARTS = {
  dropdown: { Item: DropdownMenuItem, Separator: DropdownMenuSeparator, Sub: DropdownMenuSub, SubTrigger: DropdownMenuSubTrigger, SubContent: DropdownMenuSubContent },
  context: { Item: ContextMenuItem, Separator: ContextMenuSeparator, Sub: ContextMenuSub, SubTrigger: ContextMenuSubTrigger, SubContent: ContextMenuSubContent },
} as const;

/** Move to group and Move up / down, in the row's ⋯ menu and its right-click menu. */
function OrganizeItems({ o, kind }: { o: RowOrganize; kind: keyof typeof MENU_PARTS }) {
  const P = MENU_PARTS[kind] as unknown as typeof MENU_PARTS.dropdown;
  return (
    <>
      <P.Sub>
        <P.SubTrigger className="gap-2">
          <Folder className="h-3.5 w-3.5" />
          Move to group
        </P.SubTrigger>
        <P.SubContent className="max-h-72 w-48 overflow-y-auto">
          {o.groups.map((g) => (
            <P.Item key={g.id} onSelect={() => o.onSetGroup(g.id)} className="gap-2">
              <Check className={cn("h-3.5 w-3.5", o.groupId === g.id ? "opacity-100" : "opacity-0")} />
              <span className="min-w-0 truncate">{g.name}</span>
            </P.Item>
          ))}
          {o.groups.length > 0 && <P.Separator />}
          <P.Item onSelect={o.onNewGroup} className="gap-2">
            <FolderPlus className="h-3.5 w-3.5" />
            New group…
          </P.Item>
          {o.groupId && (
            <P.Item onSelect={() => o.onSetGroup(null)} className="gap-2">
              <FolderMinus className="h-3.5 w-3.5" />
              Remove from group
            </P.Item>
          )}
        </P.SubContent>
      </P.Sub>
      <P.Item disabled={!o.canMoveUp} onSelect={() => o.onMove(-1)} className="gap-2">
        <ArrowUp className="h-3.5 w-3.5" />
        Move up
      </P.Item>
      <P.Item disabled={!o.canMoveDown} onSelect={() => o.onMove(1)} className="gap-2">
        <ArrowDown className="h-3.5 w-3.5" />
        Move down
      </P.Item>
    </>
  );
}

function SessionRow({
  session,
  active,
  streaming,
  agent,
  agentName,
  showAgent,
  styles,
  onSelect,
  onRename,
  onTogglePin,
  onAskDelete,
  checkRuns,
  checkRunsActive,
  channelName,
  organize,
}: {
  session: HistorySession;
  active: boolean;
  streaming: boolean;
  agent?: AgentConfig;
  agentName: string;
  showAgent: boolean;
  styles: HistoryStyles;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, pinned: boolean) => void;
  onAskDelete: (session: HistorySession) => void;
  /** Where this chat's scheduled checks work: a sub-row under it. */
  checkRuns?: HistorySession;
  checkRunsActive?: boolean;
  /** The channel the chat comes from, shown small at the end (none: a chat in Polpo). */
  channelName?: string;
  organize?: RowOrganize;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const pinned = !!session.starred;
  const title = session.title || "Untitled";
  const rename = () => onRename(session.id, title);
  const togglePin = () => onTogglePin(session.id, !pinned);
  const askDelete = () => onAskDelete(session);

  return (
    <>
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          className={cn("group/row relative", organize?.dragging && "opacity-50")}
          data-session-row={session.id}
          draggable={!!organize}
          onDragStart={organize?.onDragStart}
          onDragOver={organize?.onDragOver}
          onDrop={organize?.onDrop}
          onDragEnd={organize?.onDragEnd}
        >
          {organize?.dropBefore && (
            <span aria-hidden data-testid="drop-indicator" className="pointer-events-none absolute inset-x-2 -top-px z-10 h-0.5 rounded-pill bg-primary" />
          )}
          <button
            type="button"
            data-history-row
            data-session-id={session.id}
            aria-current={active ? "page" : undefined}
            title={[title, showAgent ? agentName : "", channelName ?? ""].filter(Boolean).join(" · ")}
            onClick={() => onSelect(session.id)}
            className={cn(styles.row, "pr-8", active ? styles.rowActive : styles.rowIdle)}
          >
            {showAgent && (
              session.agent
                ? (
                  <RowAvatar
                    avatar={agent?.identity?.avatar}
                    name={agentName}
                    color={agent?.identity?.color}
                    size="xs"
                    className="size-4"
                    fallbackVariant="circle"
                    shape="circle"
                  />
                )
                : <OrchestratorMark className="size-4 text-micro" />
            )}
            {session.parentSessionId && (
              <GitBranch className="h-3 w-3 shrink-0 opacity-60" aria-label="Branch" />
            )}
            <span className="min-w-0 flex-1 truncate">{title}</span>
            {channelName && (
              <span className={cn("shrink-0 text-micro transition-opacity group-hover/row:opacity-0", styles.muted, streaming && "opacity-0")}>{channelName}</span>
            )}
          </button>
          {streaming && (
            <span
              aria-label="Running"
              role="status"
              className={cn(
                "pointer-events-none absolute right-3 top-1/2 flex h-2 w-2 -translate-y-1/2 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0",
                menuOpen && "opacity-0",
              )}
            >
              <span className="absolute inline-flex h-full w-full animate-ping rounded-pill bg-primary opacity-60" />
              <span className="relative inline-flex h-2 w-2 rounded-pill bg-primary" />
            </span>
          )}
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Chat actions"
                tabIndex={-1}
                onClick={(e) => e.stopPropagation()}
                className={cn(
                  "absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md outline-none transition-opacity focus-visible:opacity-100",
                  styles.iconButton,
                  menuOpen ? "opacity-100" : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
                )}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44" onClick={(e) => e.stopPropagation()}>
              <DropdownMenuItem onSelect={togglePin} className="gap-2">
                {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                {pinned ? "Unpin" : "Pin"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={rename} className="gap-2">
                <Pencil className="h-3.5 w-3.5" />
                Rename
              </DropdownMenuItem>
              {organize && <OrganizeItems o={organize} kind="dropdown" />}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={askDelete} className="gap-2 text-destructive focus:text-destructive">
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onSelect={togglePin} className="gap-2">
          {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
          {pinned ? "Unpin" : "Pin"}
        </ContextMenuItem>
        <ContextMenuItem onSelect={rename} className="gap-2">
          <Pencil className="h-3.5 w-3.5" />
          Rename
        </ContextMenuItem>
        {organize && <OrganizeItems o={organize} kind="context" />}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={askDelete} className="gap-2 text-destructive focus:text-destructive">
          <Trash2 className="h-3.5 w-3.5" />
          Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {checkRuns && (
      <button
        type="button"
        data-history-row
        data-session-id={checkRuns.id}
        data-testid="check-runs-row"
        aria-current={checkRunsActive ? "page" : undefined}
        title="Where this chat's scheduled checks work"
        onClick={() => onSelect(checkRuns.id)}
        className={cn(styles.row, "pl-7 text-caption", checkRunsActive ? styles.rowActive : cn(styles.rowIdle, "text-muted-foreground"))}
      >
        <CornerDownRight className="h-3 w-3 shrink-0 opacity-60" aria-hidden />
        <Clock className="h-3 w-3 shrink-0 opacity-70" aria-hidden />
        <span className="min-w-0 flex-1 truncate">Checks</span>
      </button>
    )}
    </>
  );
}

function SectionLabel({ children, styles, sticky, action }: {
  children: ReactNode;
  styles: HistoryStyles;
  sticky?: boolean;
  action?: ReactNode;
}) {
  return (
    <div className={cn(
      "flex items-center gap-1 px-3 pb-1 pt-3",
      sticky && cn("sticky top-0 z-10", styles.stickyBg),
    )}>
      <span className={cn("min-w-0 flex-1 truncate", styles.label)}>{children}</span>
      {action}
    </div>
  );
}

const GROUP_OPTIONS: Array<[ChatHistoryGroup, string]> = [
  ["date", "Date"], ["agent", "Agent"], ["channel", "Channel"], ["status", "Status"], ["custom", "My groups"], ["none", "None"],
];
const SORT_OPTIONS: Array<[ChatHistorySort, string]> = [["recent", "Most recent"], ["name", "Name"], ["manual", "My order"]];
const KIND_OPTIONS: Array<[ChatHistoryKind, string]> = [["all", "All chats"], ["direct", "Direct chats"], ["groups", "Channel groups"]];

/** The list's section title for a grouping. */
function viewTitle(group: ChatHistoryGroup): string {
  return { date: "Recents", agent: "By agent", channel: "By channel", status: "By status", custom: "My groups", none: "All chats" }[group];
}

function toggled(list: readonly string[], key: string): string[] {
  return list.includes(key) ? list.filter((k) => k !== key) : [...list, key];
}

/** Group, sort and filter the history (the ⚙ next to the section title). */
function ViewMenu({ view, styles, channels, agents, agentLabel, onNewGroup }: {
  view: ChatHistoryView;
  styles: HistoryStyles;
  /** The channels the chats come from (web first). */
  channels: string[];
  /** The agents with chats (the orchestrator's key first). */
  agents: string[];
  agentLabel: (key: string) => string;
  onNewGroup: () => void;
}) {
  const filtered = viewHasFilters(view);
  const count = (n: number) => (n > 0 ? <span className={cn("ml-auto text-micro tabular-nums", styles.muted)}>{n}</span> : null);
  // a checkbox click keeps the menu open: several channels or agents in one go
  const keepOpen = (event: Event) => event.preventDefault();
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="View options"
              data-filtered={filtered || undefined}
              className={cn("relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md", styles.iconButton)}
            >
              <SlidersHorizontal className="h-3 w-3" />
              {filtered && <span aria-hidden className="absolute right-0 top-0 h-1.5 w-1.5 rounded-pill bg-primary" />}
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">Group, sort and filter</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">Group by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={view.group} onValueChange={(v) => setChatHistoryView({ group: v as ChatHistoryGroup })}>
          {GROUP_OPTIONS.map(([value, label]) => (
            <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">Sort by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={view.sort} onValueChange={(v) => setChatHistoryView({ sort: v as ChatHistorySort })}>
          {SORT_OPTIONS.map(([value, label]) => (
            <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">Filter</DropdownMenuLabel>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2">Channel{count(view.channels.length)}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-72 w-52 overflow-y-auto">
            {channels.map((key) => (
              <DropdownMenuCheckboxItem
                key={key}
                checked={view.channels.includes(key)}
                onSelect={keepOpen}
                onCheckedChange={() => setChatHistoryView({ channels: toggled(view.channels, key) })}
              >
                {channelLabel(key)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2">Agent{count(view.agents.length)}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-72 w-56 overflow-y-auto">
            {agents.map((key) => (
              <DropdownMenuCheckboxItem
                key={key}
                checked={view.agents.includes(key)}
                onSelect={keepOpen}
                onCheckedChange={() => setChatHistoryView({ agents: toggled(view.agents, key) })}
              >
                <span className="min-w-0 truncate">{agentLabel(key)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2">Status{count(view.status === "all" ? 0 : 1)}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-44">
            <DropdownMenuRadioGroup value={view.status} onValueChange={(v) => setChatHistoryView({ status: v === "running" ? "running" : "all" })}>
              <DropdownMenuRadioItem value="all">Any status</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="running">Working now</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2">Kind{count(view.kind === "all" ? 0 : 1)}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-44">
            <DropdownMenuRadioGroup value={view.kind} onValueChange={(v) => setChatHistoryView({ kind: v as ChatHistoryKind })}>
              {KIND_OPTIONS.map(([value, label]) => (
                <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onNewGroup} className="gap-2">
          <FolderPlus className="h-3.5 w-3.5" />
          New group
        </DropdownMenuItem>
        {filtered && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => clearChatHistoryFilters()} className="gap-2">
              <X className="h-3.5 w-3.5" />
              Clear filters
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What the filters keep, in words ("WhatsApp, Telegram · Atlas · Working now"). */
function filterSummary(view: ChatHistoryView, agentLabel: (key: string) => string): string {
  const kind = view.kind === "direct" ? "Direct chats" : view.kind === "groups" ? "Channel groups" : "";
  return [
    view.channels.map(channelLabel).join(", "),
    view.agents.map(agentLabel).join(", "),
    view.status === "running" ? "Working now" : "",
    kind,
  ].filter(Boolean).join(" · ");
}

/** The group's name being edited: Enter or leaving the field saves it, Escape keeps the old one. */
function GroupNameInput({ group, onDone }: { group: ChatGroup; onDone: () => void }) {
  const [value, setValue] = useState(group.name);
  const commit = () => { renameChatGroup(group.id, value); onDone(); };
  return (
    <input
      autoFocus
      aria-label="Group name"
      value={value}
      maxLength={80}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") { e.preventDefault(); commit(); }
        if (e.key === "Escape") { e.preventDefault(); onDone(); }
      }}
      className="min-w-0 flex-1 rounded-sm bg-transparent text-caption font-medium outline-none ring-1 ring-ring/40"
    />
  );
}

/** A group of the person's: its title (renamed in place), its chats count, its menu; a drop target. */
function GroupHeader({ group, count, index, total, styles, renaming, onRenamed, onRename, dropping, onDragOver, onDrop, onDragLeave }: {
  group: ChatGroup;
  count: number;
  index: number;
  total: number;
  styles: HistoryStyles;
  renaming: boolean;
  onRenamed: () => void;
  onRename: () => void;
  dropping: boolean;
  onDragOver: (event: ReactDragEvent) => void;
  onDrop: (event: ReactDragEvent) => void;
  onDragLeave: () => void;
}) {
  return (
    <div
      data-group-header={group.id}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragLeave={onDragLeave}
      className={cn(
        "group/gh sticky top-0 z-10 flex items-center gap-1 rounded-md px-3 pb-1 pt-3",
        styles.stickyBg,
        dropping && "bg-primary/10",
      )}
    >
      <Folder className={cn("h-3 w-3 shrink-0", styles.muted)} aria-hidden />
      {renaming ? (
        <GroupNameInput group={group} onDone={onRenamed} />
      ) : (
        <span className={cn("min-w-0 flex-1 truncate", styles.label)}>{group.name}</span>
      )}
      <span className={cn("text-micro tabular-nums", styles.muted)}>{count}</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Group actions: ${group.name}`}
            className={cn("inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md opacity-0 transition-opacity focus-visible:opacity-100 group-hover/gh:opacity-100 data-[state=open]:opacity-100", styles.iconButton)}
          >
            <MoreHorizontal className="h-3 w-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onSelect={onRename} className="gap-2">
            <Pencil className="h-3.5 w-3.5" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem disabled={index === 0} onSelect={() => moveChatGroupBy(group.id, -1)} className="gap-2">
            <ArrowUp className="h-3.5 w-3.5" />
            Move up
          </DropdownMenuItem>
          <DropdownMenuItem disabled={index >= total - 1} onSelect={() => moveChatGroupBy(group.id, 1)} className="gap-2">
            <ArrowDown className="h-3.5 w-3.5" />
            Move down
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => deleteChatGroup(group.id)} className="gap-2">
            <FolderMinus className="h-3.5 w-3.5" />
            Remove group
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

// ── the list ──

export function ChatHistoryList({
  sessions,
  activeSessionId,
  streamingSessionIds,
  onSelect,
  onNew,
  onNewGroup,
  onDelete,
  onRename,
  onTogglePin,
  renderGroups,
  surface,
  onClose,
  closeClassName,
  now,
}: ChatHistoryListProps) {
  const styles = historyStyles(surface);
  const orchestratorName = useOrchestratorName();
  const { agents } = useAgents();
  const view = useChatHistoryView();
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<HistorySession | null>(null);
  const [deleteFiles, setDeleteFiles] = useState(true);
  useEffect(() => { if (deleteTarget) setDeleteFiles(true); }, [deleteTarget]);
  const [collapsedAgents, setCollapsedAgents] = useState<Set<string>>(() => new Set());
  const [expandedAgents, setExpandedAgents] = useState<Set<string>>(() => new Set());
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const agentMap = useMemo(
    () => new Map((agents ?? []).map((a) => [a.name, a] as const)),
    [agents],
  );
  const agentLabel = useCallback((key: string) => {
    if (key === ORCHESTRATOR_KEY) return orchestratorName;
    const agent = agentMap.get(key);
    return agent?.identity?.displayName ?? agent?.name ?? key;
  }, [agentMap, orchestratorName]);

  const streaming = useMemo(() => new Set(streamingSessionIds), [streamingSessionIds]);
  const searching = query.trim() !== "";
  // the sessions where checks work are not chats: each shows under the chat it reports to
  const { chats, runsOf } = useMemo(() => splitCheckRuns(sessions), [sessions]);
  const filtered = viewHasFilters(view);
  const searched = useMemo(() => filterSessions(chats, query, agentLabel), [chats, query, agentLabel]);
  const matching = useMemo(() => applyFilters(searched, view, streaming), [searched, view, streaming]);
  const pinned = useMemo(() => sortSessions(pinnedOf(matching), view.sort, view.order), [matching, view.sort, view.order]);
  const rest = useMemo(() => sortSessions(unpinnedOf(matching), view.sort, view.order), [matching, view.sort, view.order]);
  const clock = now ?? new Date();
  const clockDay = `${clock.getFullYear()}-${clock.getMonth()}-${clock.getDate()}`;
  // The sections of the chosen grouping, each sorted as chosen ("agent" renders its own way).
  const sections = useMemo((): HistorySection<HistorySession>[] => {
    const sorted = (list: HistorySection<HistorySession>[]) => list.map((sec) => ({ ...sec, items: sortSessions(sec.items, view.sort, view.order) }));
    switch (view.group) {
      case "agent": return sorted(groupByAgent(rest, agentLabel));
      case "channel": return groupByChannel(rest);
      case "status": return groupByStatus(rest, streaming);
      case "custom": return groupByCustom(rest, view.groups, view.groupOf, searching || filtered);
      case "none": return rest.length > 0 ? [{ key: "all", label: "", items: rest }] : [];
      default: return sorted(groupByDate(rest, clock));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the date buckets change with the day, not the instant
  }, [rest, view.group, view.sort, view.order, view.groups, view.groupOf, searching, filtered, agentLabel, streaming, clockDay]);
  // the chats in the order on screen (the person's own order starts from it)
  const visibleIds = useMemo(() => [...pinned, ...sections.flatMap((sec) => sec.items)].map((s) => s.id), [pinned, sections]);

  // ── the person's own order and groups ──
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const newGroup = useCallback((withChat?: string) => {
    const id = createChatGroup("New group", withChat);
    if (id) setRenamingGroup(id);
  }, []);
  const endDrag = useCallback(() => { setDragId(null); setOverId(null); }, []);
  const draggedId = (event: ReactDragEvent) => event.dataTransfer?.getData("text/x-polpo-chat") || dragId;
  // a row dropped on another lands before it (and in its group, when grouped by the person's groups)
  const organizeFor = (session: HistorySession, sectionKey: string, sectionIds: readonly string[]): RowOrganize => {
    const i = sectionIds.indexOf(session.id);
    const moveBy = (delta: -1 | 1) => {
      const j = i + delta;
      if (j < 0 || j >= sectionIds.length) return;
      let before: string | null;
      if (delta < 0) before = sectionIds[j];
      else before = sectionIds[j + 1] ?? visibleIds[visibleIds.indexOf(sectionIds[j]) + 1] ?? null;
      moveChat(session.id, before, visibleIds);
    };
    return {
      groups: view.groups,
      groupId: view.groupOf[session.id],
      canMoveUp: i > 0,
      canMoveDown: i >= 0 && i < sectionIds.length - 1,
      onMove: moveBy,
      onSetGroup: (groupId) => setChatGroup(session.id, groupId),
      onNewGroup: () => newGroup(session.id),
      dragging: dragId === session.id,
      dropBefore: overId === session.id && !!dragId && dragId !== session.id,
      onDragStart: (event) => {
        event.dataTransfer?.setData("text/x-polpo-chat", session.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        setDragId(session.id);
      },
      onDragOver: (event) => {
        const from = draggedId(event);
        if (!from || from === session.id) return;
        event.preventDefault();
        if (overId !== session.id) setOverId(session.id);
      },
      onDrop: (event) => {
        const from = draggedId(event);
        event.preventDefault();
        endDrag();
        if (!from || from === session.id) return;
        moveChat(from, session.id, visibleIds);
        if (view.group === "custom" && sectionKey !== "pinned") setChatGroup(from, sectionKey === UNGROUPED_KEY ? null : sectionKey);
      },
      onDragEnd: endDrag,
    };
  };
  // the menu's choices: the channels and agents the chats have (and any still selected)
  const channelChoices = useMemo(() => {
    const keys = new Set([WEB_CHANNEL, ...chats.map(channelKeyOf), ...view.channels]);
    return [WEB_CHANNEL, ...[...keys].filter((k) => k !== WEB_CHANNEL).sort((a, b) => channelLabel(a).localeCompare(channelLabel(b)))];
  }, [chats, view.channels]);
  const agentFilterChoices = useMemo(() => {
    const keys = new Set([...chats.map(agentKeyOf), ...view.agents]);
    const others = [...keys].filter((k) => k !== ORCHESTRATOR_KEY).sort((a, b) => agentLabel(a).localeCompare(agentLabel(b)));
    return keys.has(ORCHESTRATOR_KEY) ? [ORCHESTRATOR_KEY, ...others] : others;
  }, [chats, view.agents, agentLabel]);

  // Infinite scroll (every grouping but "agent", which previews each agent): the next page
  // when the end of the list comes into view.
  const total = view.group !== "agent" ? rest.length : 0;
  const hasMore = view.group !== "agent" && total > limit;
  useEffect(() => {
    if (!hasMore) return;
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((l) => l + HISTORY_PAGE_SIZE);
    // the viewport as root: it also sees the sentinel through a scrolling list (clipped by it)
    }, { rootMargin: "200px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, limit]);

  // Keyboard: arrows move between rows, Delete asks to delete the focused chat.
  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const root = rootRef.current;
    if (!root) return;
    const rows = [...root.querySelectorAll<HTMLElement>("[data-history-row]")];
    // "/" goes to the search (not while typing somewhere)
    if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey
      && !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable)) {
      event.preventDefault();
      searchRef.current?.focus();
      return;
    }
    if (target === searchRef.current) {
      if (event.key === "ArrowDown" && rows.length > 0) {
        event.preventDefault();
        rows[0].focus();
      } else if (event.key === "Escape" && query) {
        event.preventDefault();
        setQuery("");
      }
      return;
    }
    if (!target.hasAttribute("data-history-row")) return;
    const index = rows.indexOf(target);
    const move = (to: number) => {
      event.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, to))]?.focus();
    };
    switch (event.key) {
      case "ArrowDown": move(index + 1); break;
      case "ArrowUp":
        if (index === 0) { event.preventDefault(); searchRef.current?.focus(); } else move(index - 1);
        break;
      case "Home": move(0); break;
      case "End": move(rows.length - 1); break;
      case "Delete":
      case "Backspace": {
        const id = target.dataset.sessionId;
        const session = id ? sessions.find((s) => s.id === id) : undefined;
        if (session) {
          event.preventDefault();
          setDeleteTarget(session);
        }
        break;
      }
    }
  }, [query, sessions]);

  const row = (session: HistorySession, showAgent: boolean, section?: { key: string; ids: readonly string[] }, showChannel = view.group !== "channel") => {
    const key = agentKeyOf(session);
    return (
      <SessionRow
        key={session.id}
        session={session}
        active={session.id === activeSessionId}
        streaming={streaming.has(session.id)}
        agent={session.agent ? agentMap.get(session.agent) : undefined}
        agentName={agentLabel(key)}
        showAgent={showAgent}
        styles={styles}
        onSelect={onSelect}
        onRename={onRename}
        onTogglePin={onTogglePin}
        onAskDelete={setDeleteTarget}
        checkRuns={runsOf.get(session.id)}
        checkRunsActive={!!activeSessionId && runsOf.get(session.id)?.id === activeSessionId}
        channelName={showChannel && session.channel ? channelLabel(session.channel) : undefined}
        organize={section ? organizeFor(session, section.key, section.ids) : undefined}
      />
    );
  };

  const agentChoices = useMemo(
    () => [...(agents ?? [])].sort((a, b) => agentLabel(a.name).localeCompare(agentLabel(b.name))),
    [agents, agentLabel],
  );

  const renderSections = () => {
    let budget = limit;
    const out: ReactNode[] = [];
    for (const section of sections) {
      if (budget <= 0) break;
      const items = section.items.slice(0, budget);
      budget -= items.length;
      const ids = section.items.map((s) => s.id);
      const group = view.group === "custom" ? view.groups.find((g) => g.id === section.key) : undefined;
      const groupIndex = group ? view.groups.indexOf(group) : -1;
      out.push(
        <section key={section.key} aria-label={section.label || viewTitle(view.group)}>
          {group ? (
            <GroupHeader
              group={group}
              count={section.items.length}
              index={groupIndex}
              total={view.groups.length}
              styles={styles}
              renaming={renamingGroup === group.id}
              onRename={() => setRenamingGroup(group.id)}
              onRenamed={() => setRenamingGroup(null)}
              dropping={overId === `group:${group.id}`}
              onDragOver={(event) => {
                if (!draggedId(event)) return;
                event.preventDefault();
                if (overId !== `group:${group.id}`) setOverId(`group:${group.id}`);
              }}
              onDragLeave={() => { if (overId === `group:${group.id}`) setOverId(null); }}
              onDrop={(event) => {
                const from = draggedId(event);
                event.preventDefault();
                endDrag();
                if (from) setChatGroup(from, group.id);
              }}
            />
          ) : section.label && <SectionLabel styles={styles} sticky>{section.label}</SectionLabel>}
          <div className="space-y-px">{items.map((s) => row(s, true, { key: section.key, ids }))}</div>
          {group && section.items.length === 0 && (
            <p className={cn("px-3 py-1 text-caption", styles.muted)}>Drag chats here, or use Move to group</p>
          )}
        </section>,
      );
    }
    return out;
  };

  const renderByAgent = () => sections.map((section) => {
    const key = section.key;
    const agent = key !== ORCHESTRATOR_KEY ? agentMap.get(key) : undefined;
    const open = searching || !collapsedAgents.has(key);
    const showAll = searching || expandedAgents.has(key);
    const activeIndex = section.items.findIndex((s) => s.id === activeSessionId);
    const cap = showAll ? section.items.length : Math.max(AGENT_PREVIEW, activeIndex + 1);
    const visible = section.items.slice(0, cap);
    const hidden = section.items.length - visible.length;
    const toggle = () => setCollapsedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
    return (
      <section key={key} aria-label={section.label} className="pt-1">
        <div className="group/agent relative">
          <button
            type="button"
            data-history-row
            aria-expanded={open}
            onClick={toggle}
            className={cn(styles.row, "pr-8", styles.rowIdle)}
          >
            <ChevronRight className={cn("h-3 w-3 shrink-0 opacity-50 transition-transform", open && "rotate-90")} />
            {agent
              ? (
                <RowAvatar
                  avatar={agent.identity?.avatar}
                  name={section.label}
                  color={agent.identity?.color}
                  size="xs"
                  fallbackVariant="circle"
                  shape="circle"
                />
              )
              : key === ORCHESTRATOR_KEY
                ? <OrchestratorMark className="size-5 text-caption" />
                : <RowAvatar name={section.label} size="xs" fallbackVariant="circle" shape="circle" />}
            <span className="min-w-0 flex-1 truncate font-medium">{section.label}</span>
            <span className={cn("text-micro tabular-nums transition-opacity group-hover/agent:opacity-0", styles.muted)}>
              {section.items.length}
            </span>
          </button>
          <NewChatMenu
            align="end"
            iconClassName="h-3.5 w-3.5"
            newChatLabel={`New chat with ${section.label}`}
            newGroupLabel={`New group with ${section.label}`}
            onNewChat={() => onNew(key !== ORCHESTRATOR_KEY ? key : undefined)}
            onNewGroup={() => onNewGroup(key !== ORCHESTRATOR_KEY ? key : ORCHESTRATOR_MEMBER_ID)}
            className={cn(
              "absolute right-1 top-1/2 h-6 w-6 -translate-y-1/2 rounded-md opacity-0 transition-opacity focus-visible:opacity-100 group-hover/agent:opacity-100 data-[state=open]:opacity-100",
              styles.iconButton,
            )}
          />
        </div>
        {open && (
          <div className="space-y-px pl-3">
            {visible.map((s) => row(s, false, { key, ids: section.items.map((it) => it.id) }))}
            {(hidden > 0 || (expandedAgents.has(key) && section.items.length > AGENT_PREVIEW && !searching)) && (
              <button
                type="button"
                onClick={() => setExpandedAgents((prev) => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key); else next.add(key);
                  return next;
                })}
                className={cn(styles.row, styles.rowIdle, "py-1 text-caption")}
              >
                {hidden > 0 ? `Show ${hidden} more` : "Show less"}
              </button>
            )}
          </div>
        )}
      </section>
    );
  });

  const groupsNode = renderGroups?.(query) ?? null;
  const empty = sessions.length === 0;
  const noMatches = searching && matching.length === 0;
  const noFilterMatches = !searching && filtered && matching.length === 0 && !empty;

  return (
    <div
      ref={rootRef}
      onKeyDown={onKeyDown}
      className={cn("flex min-h-0 flex-1 flex-col", surface === "panel" && "px-2 pt-2")}
    >
      {/* New chat + search */}
      <div className="shrink-0 space-y-px pb-1">
        <div className="flex items-center gap-1">
          <div className="group/new relative min-w-0 flex-1">
            <button
              type="button"
              data-history-row
              onClick={() => onNew()}
              className={cn(styles.row, "pr-8 font-medium", styles.rowIdle)}
            >
              <SquarePen className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">New chat</span>
            </button>
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="New chat options"
                      className={cn(
                        "absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md",
                        styles.iconButton,
                      )}
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">New chat with an agent, or a group</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="max-h-80 w-56 overflow-y-auto">
                <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">New chat with</DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => onNew()} className="gap-2">
                  <OrchestratorMark className="size-4 text-micro" />
                  <span className="min-w-0 flex-1 truncate">{orchestratorName}</span>
                </DropdownMenuItem>
                {agentChoices.map((agent) => (
                  <DropdownMenuItem key={agent.name} onSelect={() => onNew(agent.name)} className="gap-2">
                    <RowAvatar
                      avatar={agent.identity?.avatar}
                      name={agentLabel(agent.name)}
                      color={agent.identity?.color}
                      size="xs"
                      className="size-4"
                      fallbackVariant="circle"
                      shape="circle"
                    />
                    <span className="min-w-0 flex-1 truncate">{agentLabel(agent.name)}</span>
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => onNewGroup()} className="gap-2">
                  <UsersRound className="h-3.5 w-3.5" />
                  New group
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {onClose && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close chat history"
                  className={cn("inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg", styles.iconButton, closeClassName)}
                >
                  <X className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">Close</TooltipContent>
            </Tooltip>
          )}
        </div>
        <label className={cn("flex cursor-text items-center gap-2 rounded-lg px-3 py-1.5 transition-colors", styles.search)}>
          <Search className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
          <input
            ref={searchRef}
            type="text"
            enterKeyHint="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats"
            aria-label="Search chats"
            className="min-w-0 flex-1 bg-transparent text-small outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => { setQuery(""); searchRef.current?.focus(); }}
              className={cn("inline-flex h-5 w-5 items-center justify-center rounded-md", styles.iconButton)}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </label>
      </div>

      {/* The lists */}
      {/* In the mobile sheet the sheet itself scrolls: no nested scroll area there. */}
      <div
        ref={scrollRef}
        className={cn("pb-3", surface !== "sheet" && "min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain")}
      >
        {pinned.length > 0 && (
          <section aria-label="Pinned" className="pb-2">
            <SectionLabel styles={styles}>Pinned</SectionLabel>
            <div className="space-y-px">{pinned.map((s) => row(s, true, { key: "pinned", ids: pinned.map((p) => p.id) }))}</div>
          </section>
        )}

        {groupsNode}

        {empty && !searching ? (
          <p className={cn("px-3 pt-3 text-small", styles.muted)}>No chats yet</p>
        ) : noMatches ? (
          <p className={cn("px-3 pt-3 text-small", styles.muted)}>No chats match your search</p>
        ) : (rest.length > 0 || filtered || (view.group === "custom" && view.groups.length > 0)) && (
          <div>
            <SectionLabel
              styles={styles}
              action={(
                <ViewMenu
                  view={view}
                  styles={styles}
                  channels={channelChoices}
                  agents={agentFilterChoices}
                  agentLabel={agentLabel}
                  onNewGroup={() => newGroup()}
                />
              )}
            >
              {viewTitle(view.group)}
            </SectionLabel>
            {filtered && (
              <div className={cn("flex items-center gap-1 px-3 pb-1 text-caption", styles.muted)} data-testid="history-filters">
                <span className="min-w-0 flex-1 truncate" title={filterSummary(view, agentLabel)}>{filterSummary(view, agentLabel)}</span>
                <button type="button" onClick={() => clearChatHistoryFilters()} className={cn("shrink-0 rounded-md px-1", styles.iconButton)}>
                  Clear
                </button>
              </div>
            )}
            {noFilterMatches && (
              <p className={cn("px-3 pt-2 text-small", styles.muted)}>No chats with these filters</p>
            )}
            {view.group === "agent" ? renderByAgent() : renderSections()}
            {hasMore && (
              <div ref={sentinelRef} className="px-3 pt-1">
                <button
                  type="button"
                  onClick={() => setLimit((l) => l + HISTORY_PAGE_SIZE)}
                  className={cn(styles.row, styles.rowIdle, "py-1 text-caption")}
                >
                  Show more
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title="Delete chat?"
        description={(
          <>
            <span className="font-medium text-foreground">{deleteTarget?.title || "Untitled"}</span>
            {" "}and its messages will be deleted. This can't be undone.
            <label className="mt-3 flex items-start gap-2 text-left text-foreground">
              <input type="checkbox" className="mt-0.5" checked={deleteFiles} onChange={(e) => setDeleteFiles(e.target.checked)} data-testid="chat-delete-files" />
              <span>Also delete its files: the attachments uploaded in it and the images it made (a file another chat also uses stays).</span>
            </label>
          </>
        )}
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target) onDelete(target.id, { files: deleteFiles });
        }}
      />
    </div>
  );
}
