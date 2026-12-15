import { nanoid } from "nanoid";
import { readFileSync, existsSync, statSync } from "node:fs";
import { POLPO_EVENT_NAMES, HIGH_FREQUENCY_EVENTS, normalizeNotificationLanguage } from "@polpo-ai/core";
import type { TypedEmitter, PolpoEvent, PolpoEventMap } from "../core/events.js";
import type { NotificationsConfig, NotificationRule, NotificationChannelConfig, NotificationCondition, TaskOutcome, OutcomeType, ScopedNotificationRules, NotificationAction, ApnsSettings, NotificationLanguage } from "../core/types.js";
import type { NotificationChannel, Notification, OutcomeAttachment } from "./types.js";
import type { NotificationStore, NotificationRecord } from "../core/notification-store.js";
import type { NotificationOrigin } from "@polpo-ai/core";
import { defaultTitle, defaultBody, applyTemplate, type NotificationNames } from "./templates.js";
import { SlackChannel } from "./channels/slack.js";
import { TelegramChannel } from "./channels/telegram.js";
import { EmailChannel } from "./channels/email.js";
import { WebhookChannel } from "./channels/webhook.js";
import { WhatsAppChannel } from "./channels/whatsapp.js";
import { PushChannel } from "./channels/push.js";
import { ExpoPushChannel } from "./channels/expo-push.js";
import { ApnsPushChannel } from "./channels/apns-push.js";
import { MobilePushChannel } from "./channels/mobile-push.js";
import { apnsClientFor } from "./apns/client.js";
import type { PushHints } from "./push-payload.js";
import { WaBusinessChannel } from "./channels/whatsapp-business.js";
import { waBusinessServiceFor } from "./whatsapp-business-service.js";
import { slackPosterFor } from "./slack-service.js";
import { apnsTokenStoreFor, expoTokenStoreFor } from "../stores/notification-device-stores.js";

export type { NotificationChannel, Notification, OutcomeAttachment } from "./types.js";
export type { NotificationNames } from "./templates.js";
export type { NotificationStore, NotificationRecord, NotificationStatus } from "../core/notification-store.js";

/**
 * Event-driven notification router.
 *
 * Subscribes to PolpoEventMap events, matches them against configured rules,
 * and dispatches notifications to the appropriate channels.
 *
 * Features:
 * - Glob-style event pattern matching ("task:*", "mission:completed")
 * - Optional condition filters on event payloads
 * - Per-rule cooldown/throttling
 * - Pluggable channel adapters (Slack, Telegram, Email, Webhook)
 */
export class NotificationRouter {
  private channels = new Map<string, NotificationChannel>();
  private channelConfigs = new Map<string, NotificationChannelConfig>();
  private rules: NotificationRule[] = [];
  private cooldowns = new Map<string, number>(); // ruleId → last dispatch timestamp
  private listeners: Array<{ event: string; fn: (...args: unknown[]) => void }> = [];
  /** Track which concrete events we're already subscribed to (avoid duplicate listeners) */
  private subscribedEvents = new Set<string>();
  private started = false;
  /** Optional persistent store for notification history. */
  private store?: NotificationStore;
  /** Optional callback to resolve task outcomes by taskId (for approval events etc.) */
  private outcomeResolver?: (taskId: string) => TaskOutcome[] | undefined | Promise<TaskOutcome[] | undefined>;
  /** Optional callback to execute notification actions (create_task, execute_plan, etc.) */
  private actionExecutor?: (action: NotificationAction) => Promise<string>;
  /** Optional callback to resolve scoped notification rules from event payload.
   *  Returns task-level and mission-level notifications for scope resolution. */
  private scopeResolver?: (data: unknown) => { taskNotifications?: ScopedNotificationRules; missionNotifications?: ScopedNotificationRules } | undefined | Promise<{ taskNotifications?: ScopedNotificationRules; missionNotifications?: ScopedNotificationRules } | undefined>;

  private polpoDir?: string;
  /** Optional callback giving native pushes their badge (pending count) and the options of what is asked. */
  private pushHintsResolver?: (event: string, data: unknown) => PushHints | undefined | Promise<PushHints | undefined>;

  /** Optional callback giving the APNs settings (settings.apns; the environment wins). */
  private apnsSettingsResolver?: () => ApnsSettings | undefined;

  /** Optional callback giving the names behind an event's ids (task title, agent, mission name) for the default texts. */
  private nameResolver?: (data: unknown) => NotificationNames | undefined | Promise<NotificationNames | undefined>;

  /** Language of the default texts (settings.notifications.language). */
  private language: NotificationLanguage = "en";

  constructor(private emitter: TypedEmitter) {}

  /** Set a callback that reads settings.apns, for the native iOS side of the mobile push channel. */
  setApnsSettingsResolver(resolver: () => ApnsSettings | undefined): void {
    this.apnsSettingsResolver = resolver;
  }

  /** Set a callback that looks up the names behind an event's ids (task title, agent, mission name) for the default texts. */
  setNameResolver(resolver: (data: unknown) => NotificationNames | undefined | Promise<NotificationNames | undefined>): void {
    this.nameResolver = resolver;
  }

  /** Language of the default notification texts ("en" unless settings.notifications.language says otherwise). */
  getLanguage(): NotificationLanguage {
    return this.language;
  }

  /** Set a callback that resolves push hints (app-icon badge, choices) for native push channels. */
  setPushHintsResolver(resolver: (event: string, data: unknown) => PushHints | undefined | Promise<PushHints | undefined>): void {
    this.pushHintsResolver = resolver;
  }

  /** Set a callback that resolves task outcomes by taskId.
   *  Used when the event payload doesn't include outcomes directly (e.g. approval:requested). */
  setOutcomeResolver(resolver: (taskId: string) => TaskOutcome[] | undefined | Promise<TaskOutcome[] | undefined>): void {
    this.outcomeResolver = resolver;
  }

  /** Set a callback that resolves scoped notification rules from event data.
   *  Used to look up task.notifications / plan.notifications for scope resolution. */
  setScopeResolver(resolver: (data: unknown) => { taskNotifications?: ScopedNotificationRules; missionNotifications?: ScopedNotificationRules } | undefined | Promise<{ taskNotifications?: ScopedNotificationRules; missionNotifications?: ScopedNotificationRules } | undefined>): void {
    this.scopeResolver = resolver;
  }

  /** Get a channel instance by ID. */
  getChannel(channelId: string): NotificationChannel | undefined {
    return this.channels.get(channelId);
  }

  /** Set a callback that executes notification actions (create_task, execute_plan, etc.).
   *  Injected by the orchestrator to avoid circular dependencies. */
  setActionExecutor(executor: (action: NotificationAction) => Promise<string>): void {
    this.actionExecutor = executor;
  }

  /** Set the notification store for persisting notification history. */
  setStore(store: NotificationStore): void {
    this.store = store;
  }

  /** Get the notification store (if configured). */
  getStore(): NotificationStore | undefined {
    return this.store;
  }

  /**
   * Initialize from configuration.
   * Creates channel instances and registers rules.
   */
  init(config: NotificationsConfig, polpoDir?: string): void {
    this.polpoDir = polpoDir;
    this.language = normalizeNotificationLanguage(config.language) ?? "en";
    // Create channel instances
    for (const [id, channelConfig] of Object.entries(config.channels)) {
      try {
        const channel = this.createChannel(channelConfig, id);
        this.channels.set(id, channel);
        this.channelConfigs.set(id, channelConfig);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitter.emit("log", {
          level: "warn",
          message: `[notifications] Failed to create channel "${id}": ${msg}`,
        });
      }
    }

    // Register rules
    this.rules = config.rules;
  }

  /**
   * Start listening to orchestrator events.
   * Subscribes to all unique event patterns from the configured rules.
   */
  start(): void {
    this.started = true;

    // Collect all unique event patterns
    const patterns = new Set<string>();
    for (const rule of this.rules) {
      for (const pattern of rule.events) {
        patterns.add(pattern);
      }
    }

    // Subscribe to matching events
    this.subscribePatterns(patterns);
  }

  /**
   * Subscribe to concrete events matching the given glob patterns.
   * Skips events that are already subscribed to (idempotent).
   */
  private subscribePatterns(patterns: Iterable<string>): void {
    const allEvents = getAllEventNames();

    for (const pattern of patterns) {
      for (const event of allEvents) {
        if (ruleMatches(pattern, event) && !this.subscribedEvents.has(event)) {
          this.subscribedEvents.add(event);
          const fn = (data: unknown) => this.handleEvent(event, data);
          this.emitter.on(event as PolpoEvent, fn as (payload: PolpoEventMap[PolpoEvent]) => void);
          this.listeners.push({ event, fn });
        }
      }
    }
  }

  /**
   * Handle an incoming event — resolve scoped rules and dispatch notifications.
   *
   * Uses resolveRules() to determine the effective rule set based on
   * task > plan > global scope precedence.
   */
  private async handleEvent(event: string, data: unknown): Promise<void> {
    // Resolve scoped rules: task > plan > global
    let taskNotifications: ScopedNotificationRules | undefined;
    let planNotifications: ScopedNotificationRules | undefined;
    if (this.scopeResolver) {
      try {
        const scope = await this.scopeResolver(data);
        taskNotifications = scope?.taskNotifications;
        planNotifications = scope?.missionNotifications;
      } catch {
        // Scope resolution failed — fall back to global rules only
      }
    }

    const effectiveRules = this.resolveRules(event, taskNotifications, planNotifications);

    for (const rule of effectiveRules) {
      // Check optional JSON condition (pure data — no eval)
      if (rule.condition) {
        try {
          if (!evaluateCondition(rule.condition, data)) continue;
        } catch {
          continue;
        }
      }

      // Check cooldown
      if (rule.cooldownMs) {
        const lastDispatch = this.cooldowns.get(rule.id);
        if (lastDispatch && Date.now() - lastDispatch < rule.cooldownMs) {
          continue; // Still in cooldown period
        }
      }

      // Dispatch to all configured channels
      this.cooldowns.set(rule.id, Date.now());
      this.dispatch(rule, event, data);
    }
  }

  /** The names behind an event's ids, or undefined when there is no resolver or the lookup fails. */
  private async resolveNames(data: unknown): Promise<NotificationNames | undefined> {
    if (!this.nameResolver) return undefined;
    try {
      return (await this.nameResolver(data)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Dispatch a notification to all channels specified by a rule.
   */
  private async dispatch(rule: NotificationRule, event: string, data: unknown): Promise<void> {
    const severity = rule.severity ?? "info";
    let title: string;
    let body: string;
    if (rule.template) {
      // the rule's own text, as written
      title = applyTemplate(rule.template, data);
      body = applyTemplate(rule.template, data);
    } else {
      const templateCtx = { event, data, severity, language: this.language, names: this.nameResolver ? await this.resolveNames(data) : undefined };
      title = defaultTitle(templateCtx);
      body = defaultBody(templateCtx);
    }

    // Prepare outcome attachments if the rule requests them
    const attachments = rule.includeOutcomes
      ? await this.loadAttachments(data, rule.outcomeFilter, rule.maxAttachmentSize)
      : [];

    for (const channelId of rule.channels) {
      const channel = this.channels.get(channelId);
      if (!channel) {
        this.emitter.emit("log", {
          level: "warn",
          message: `[notifications] Channel "${channelId}" not found for rule "${rule.name}"`,
        });
        continue;
      }

      const notification: Notification = {
        id: nanoid(),
        channel: channelId,
        title,
        body,
        severity,
        sourceEvent: event,
        sourceData: data,
        ruleId: rule.id,
        timestamp: new Date().toISOString(),
      };

      // Use sendWithAttachments if channel supports it and we have attachments
      const sendPromise = (attachments.length > 0 && channel.sendWithAttachments)
        ? channel.sendWithAttachments(notification, attachments)
        : channel.send(notification);

      sendPromise.then(() => {
        this.emitter.emit("notification:sent", {
          ruleId: rule.id,
          channel: channelId,
          event,
        });
        // Persist successful notification
        this.persist(notification, rule, channel.type, "sent", attachments.length, attachments);
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitter.emit("notification:failed", {
          ruleId: rule.id,
          channel: channelId,
          error: msg,
        });
        // Persist failed notification
        this.persist(notification, rule, channel.type, "failed", attachments.length, attachments, msg);
      });
    }

    // Execute action triggers (if any)
    if (rule.actions?.length && this.actionExecutor) {
      for (const action of rule.actions) {
        this.actionExecutor(action).then((result) => {
          this.emitter.emit("action:triggered", {
            ruleId: rule.id,
            actionType: action.type,
            result,
          });
        }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.emitter.emit("action:triggered", {
            ruleId: rule.id,
            actionType: action.type,
            error: msg,
          });
        });
      }
    }
  }

  /** Persist a notification record to the store (if configured). */
  private persist(
    notification: Notification,
    rule: NotificationRule,
    channelType: string,
    status: "sent" | "failed",
    attachmentCount: number,
    attachments: OutcomeAttachment[],
    error?: string,
  ): void {
    if (!this.store) return;
    try {
      const record: NotificationRecord = {
        id: notification.id,
        timestamp: notification.timestamp,
        ruleId: rule.id,
        ruleName: rule.name,
        channel: notification.channel,
        channelType,
        status,
        error,
        title: notification.title,
        body: notification.body,
        severity: notification.severity,
        sourceEvent: notification.sourceEvent,
        attachmentCount,
        attachmentTypes: attachmentCount > 0
          ? [...new Set(attachments.map(a => a.type))]
          : undefined,
      };
      this.store.append(record);
    } catch {
      // Best-effort — don't break notification flow if store write fails
    }
  }

  /**
   * Load outcome attachments from the event data.
   * Looks for outcomes in common event payload shapes:
   *   - task:transition / task:created → data.task.outcomes
   *   - mission:completed → data.report.outcomes
   *   - Direct outcomes array on data
   */
   private async loadAttachments(
    data: unknown,
    typeFilter?: OutcomeType[],
    maxSize?: number,
  ): Promise<OutcomeAttachment[]> {
    const maxBytes = maxSize ?? 10 * 1024 * 1024; // default 10MB
    let outcomes = extractOutcomes(data);

    // Fallback: if no outcomes in the payload but we have a taskId, resolve from registry
    if (outcomes.length === 0 && this.outcomeResolver && data && typeof data === "object") {
      const taskId = (data as Record<string, unknown>).taskId as string | undefined;
      if (taskId) {
        outcomes = (await this.outcomeResolver(taskId)) ?? [];
      }
    }

    if (outcomes.length === 0) return [];

    const attachments: OutcomeAttachment[] = [];
    for (const outcome of outcomes) {
      // Apply type filter
      if (typeFilter && typeFilter.length > 0 && !typeFilter.includes(outcome.type)) continue;

      const att: OutcomeAttachment = {
        label: outcome.label,
        type: outcome.type,
        mimeType: outcome.mimeType,
        text: outcome.text,
        url: outcome.url,
      };

      // Load file content for file/media outcomes
      if (outcome.path) {
        try {
          if (!existsSync(outcome.path)) continue; // skip missing files
          const stat = statSync(outcome.path);
          if (stat.size > maxBytes) continue; // skip files that are too large
          att.filePath = outcome.path;
          att.size = stat.size;
          att.content = readFileSync(outcome.path);
        } catch {
          continue; // skip unreadable files
        }
      }

      // For text/json/url outcomes without a file, include the text directly
      if (!att.content && !att.text && outcome.data) {
        att.text = JSON.stringify(outcome.data, null, 2);
      }

      attachments.push(att);
    }

    return attachments;
  }

  /**
   * Test all configured channels. Returns results per channel.
   */
  async testChannels(): Promise<Record<string, boolean>> {
    const results: Record<string, boolean> = {};
    for (const [id, channel] of this.channels) {
      try {
        results[id] = await channel.test();
      } catch {
        results[id] = false;
      }
    }
    return results;
  }

  /**
   * Test one configured channel and preserve the failure reason.
   */
  async testChannel(channelId: string): Promise<{ success: boolean; error?: string }> {
    const channel = this.channels.get(channelId);
    if (!channel) return { success: false, error: `Channel "${channelId}" not found` };

    try {
      const success = await channel.test();
      if (!success) {
        return { success: false, error: `${channel.type} channel test returned false` };
      }
      await channel.sendTest?.();
      return { success: true };
    } catch (err) {
      const config = this.channelConfigs.get(channelId)
        ?? ({ type: channel.type } as NotificationChannelConfig);
      return { success: false, error: sanitizeChannelError(err, config) };
    }
  }

  /**
   * Test an ephemeral channel config without persisting it.
   * Constructs an in-memory channel from the given config, attempts a test
   * (which for most channels also performs a real send), and returns the result.
   *
   * Errors are sanitized — no stack traces or token leaks.
   *
   * @param config The candidate channel configuration to validate.
   * @param timeoutMs Maximum time to wait before aborting (default 10s).
   */
  async testChannelConfig(
    config: NotificationChannelConfig,
    timeoutMs = 10_000,
  ): Promise<{ ok: boolean; error?: string }> {
    let channel: NotificationChannel;
    try {
      channel = this.createChannel(config);
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, config) };
    }

    const testNotification: Notification = {
      id: nanoid(),
      channel: "test-config",
      title: "Polpo connection test",
      body: "This is a test notification from Polpo to verify your channel configuration.",
      severity: "info",
      sourceEvent: "channel:test-config",
      sourceData: { test: true },
      ruleId: "test-config",
      timestamp: new Date().toISOString(),
    };

    // Race the test/send against a timeout
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ ok: false; error: string; timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({
        ok: false,
        error: "Connection timed out, network or auth issue?",
        timedOut: true,
      }), timeoutMs);
    });

    // Run channel.test() first (cheap validation), then a real send when test() returns true.
    const attempt = (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        const reachable = await channel.test();
        if (!reachable) {
          return { ok: false, error: "Channel rejected the test handshake — check credentials and target." };
        }
        // For channels where test() only validates URL shape (e.g. Slack), a real send
        // gives us actual confirmation. Failures throw, which we catch below.
        await channel.send(testNotification);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: sanitizeChannelError(err, config) };
      }
    })();

    try {
      const result = await Promise.race([attempt, timeout]);
      return { ok: result.ok, error: result.error };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Register a custom channel programmatically.
   */
  registerChannel(id: string, channel: NotificationChannel): void {
    this.channels.set(id, channel);
  }

  /**
   * Add a notification rule programmatically.
   * If the router is already started, also subscribes to any new event patterns.
   */
  addRule(rule: NotificationRule): void {
    this.rules.push(rule);

    // If already started, subscribe to events for this new rule
    if (this.started) {
      this.subscribePatterns(rule.events);
    }
  }

  /**
   * Remove a notification rule by ID.
   * Returns true if found and removed.
   */
  removeRule(ruleId: string): boolean {
    const idx = this.rules.findIndex(r => r.id === ruleId);
    if (idx === -1) return false;
    this.rules.splice(idx, 1);
    return true;
  }

  /**
   * Get currently configured rules (for API display).
   */
  getRules(): NotificationRule[] {
    return [...this.rules];
  }

  /**
   * Get configured channel IDs.
   */
  getChannelIds(): string[] {
    return [...this.channels.keys()];
  }

  // ── Scoped rule resolution ─────────────────────────────────────────

  /**
   * Resolve effective rules for an event, considering task > plan > global scope.
   *
   * Precedence:
   * 1. If the task has scoped rules matching this event, use those.
   *    - With `inherit: true`: task rules + parent (plan or global).
   *    - Without: task rules only.
   * 2. Else if the plan has scoped rules matching this event, use those.
   *    - With `inherit: true`: plan rules + global.
   *    - Without: plan rules only.
   * 3. Else: use global rules (this.rules).
   */
  resolveRules(
    event: string,
    taskNotifications?: ScopedNotificationRules,
    planNotifications?: ScopedNotificationRules,
  ): NotificationRule[] {
    const globalMatching = this.rules.filter(r =>
      r.events.some(p => ruleMatches(p, event))
    );

    // Check task scope
    if (taskNotifications?.rules?.length) {
      const taskMatching = taskNotifications.rules.filter(r =>
        r.events.some(p => ruleMatches(p, event))
      );
      if (taskMatching.length > 0) {
        if (taskNotifications.inherit) {
          // Task inherits from plan or global
          const parent = planNotifications?.rules?.length
            ? this.resolvePlanRules(event, planNotifications, globalMatching)
            : globalMatching;
          return [...taskMatching, ...parent];
        }
        return taskMatching;
      }
    }

    // Check plan scope
    if (planNotifications?.rules?.length) {
      const planMatching = this.resolvePlanRules(event, planNotifications, globalMatching);
      if (planMatching.length > 0) return planMatching;
    }

    // Fall back to global
    return globalMatching;
  }

  private resolvePlanRules(
    event: string,
    planNotifications: ScopedNotificationRules,
    globalMatching: NotificationRule[],
  ): NotificationRule[] {
    const planMatching = planNotifications.rules.filter(r =>
      r.events.some(p => ruleMatches(p, event))
    );
    if (planMatching.length > 0) {
      return planNotifications.inherit
        ? [...planMatching, ...globalMatching]
        : planMatching;
    }
    return [];
  }

  // ── Direct send (on-demand, with optional delay) ──────────────────

  /** Pending delay timers for cleanup on dispose. */
  private delayTimers = new Set<ReturnType<typeof setTimeout>>();

  /**
   * Send a notification directly to a channel, bypassing event-driven rules.
   * Optionally schedule it with a delay (in-memory setTimeout).
   *
   * Returns a promise that resolves when the notification is sent (or scheduled).
   */
  async sendDirect(opts: {
    channel: string;
    title: string;
    body: string;
    severity?: "info" | "warning" | "critical";
    delayMs?: number;
    /** Fail (throw) when the channel refuses the message, instead of only recording the failure (immediate sends). */
    throwOnError?: boolean;
    /** The name the notification log shows for it (default "Direct Send"), e.g. the trigger that sent it. */
    ruleName?: string;
    /** Where on the channel, for channels that can target one: a chat (Slack channel id, Telegram chat) and a thread (Slack). */
    target?: { chatId?: string; threadTs?: string };
    /** Who sends it (an agent's send_notification), kept on the history record. */
    origin?: NotificationOrigin;
  }): Promise<{ id: string; scheduledAt: string; firesAt: string }> {
    const ch = this.channels.get(opts.channel);
    if (!ch) throw new Error(`Channel "${opts.channel}" not found`);

    const now = new Date();
    const firesAt = new Date(now.getTime() + (opts.delayMs ?? 0));
    const notifId = nanoid();

    const doSend = async () => {
      const notification: Notification = {
        id: notifId,
        channel: opts.channel,
        title: opts.title,
        body: opts.body,
        severity: opts.severity ?? "info",
        sourceEvent: "direct:send",
        sourceData: {
          delayMs: opts.delayMs ?? 0,
          ...(opts.target?.chatId ? { chatId: opts.target.chatId } : {}),
          ...(opts.target?.threadTs ? { threadTs: opts.target.threadTs } : {}),
          ...(opts.origin ? { origin: opts.origin } : {}),
        },
        ruleId: "direct",
        timestamp: new Date().toISOString(),
      };

      try {
        await ch.send(notification);
        this.emitter.emit("notification:sent", {
          ruleId: "direct",
          channel: opts.channel,
          event: "direct:send",
        });
        // Persist
        if (this.store) {
          const record: NotificationRecord = {
            id: notification.id,
            timestamp: notification.timestamp,
            ruleId: "direct",
            ruleName: opts.ruleName ?? "Direct Send",
            channel: opts.channel,
            channelType: ch.type,
            status: "sent",
            title: notification.title,
            body: notification.body,
            severity: notification.severity,
            sourceEvent: "direct:send",
            attachmentCount: 0,
            ...(opts.origin ? { origin: opts.origin } : {}),
          };
          this.store.append(record);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitter.emit("notification:failed", {
          ruleId: "direct",
          channel: opts.channel,
          error: msg,
        });
        if (this.store) {
          const record: NotificationRecord = {
            id: notification.id,
            timestamp: notification.timestamp,
            ruleId: "direct",
            ruleName: opts.ruleName ?? "Direct Send",
            channel: opts.channel,
            channelType: ch.type,
            status: "failed",
            title: notification.title,
            body: notification.body,
            severity: notification.severity,
            sourceEvent: "direct:send",
            attachmentCount: 0,
            ...(opts.origin ? { origin: opts.origin } : {}),
            error: msg,
          };
          this.store.append(record);
        }
        if (opts.throwOnError && !(opts.delayMs && opts.delayMs > 0)) throw err;
      }
    };

    if (opts.delayMs && opts.delayMs > 0) {
      const timer = setTimeout(() => {
        this.delayTimers.delete(timer);
        doSend();
      }, opts.delayMs);
      this.delayTimers.add(timer);
    } else {
      await doSend();
    }

    return {
      id: notifId,
      scheduledAt: now.toISOString(),
      firesAt: firesAt.toISOString(),
    };
  }

  /**
   * Cleanup: remove all event listeners and cancel pending delay timers.
   */
  dispose(): void {
    for (const { event, fn } of this.listeners) {
      this.emitter.off(event as PolpoEvent, fn as (payload: PolpoEventMap[PolpoEvent]) => void);
    }
    this.listeners.length = 0;

    // Cancel all pending delayed notifications
    for (const timer of this.delayTimers) {
      clearTimeout(timer);
    }
    this.delayTimers.clear();
  }

  /**
   * Create a channel instance from config.
   */
  private createChannel(config: NotificationChannelConfig, id = "default"): NotificationChannel {
    switch (config.type) {
      case "slack": {
        // the Slack app's bot token (vault), through the instance's Slack service
        const polpoDir = this.polpoDir;
        return new SlackChannel(config, polpoDir ? () => slackPosterFor(polpoDir, id) : undefined);
      }
      case "telegram":
        return new TelegramChannel(config);
      case "email":
        return new EmailChannel(config);
      case "whatsapp":
        if (!this.polpoDir) throw new Error("WhatsApp channel requires polpoDir (pass it via init())");
        return new WhatsAppChannel(config, this.polpoDir);
      case "webhook":
        return new WebhookChannel(config);
      case "whatsapp-business":
        // the instance's WhatsApp Business service applies the window, opt-out and caps
        return new WaBusinessChannel(id, () => waBusinessServiceFor(this.polpoDir));
      case "push":
        if (!this.polpoDir) throw new Error("Push channel requires polpoDir (pass it via init())");
        return new PushChannel(config, this.polpoDir);
      case "expo-push": {
        const polpoDir = this.polpoDir;
        if (!polpoDir) throw new Error("Expo push channel requires polpoDir (pass it via init())");
        // hints read lazily: the resolver is set after the channels are created
        const hints = (n: Notification) => this.pushHintsResolver?.(n.sourceEvent, n.sourceData);
        const expoStore = expoTokenStoreFor(polpoDir);
        // the Expo app's devices, plus the native iOS app's through APNs when it is configured
        return new MobilePushChannel(
          new ExpoPushChannel(expoStore, { hints }),
          expoStore,
          new ApnsPushChannel(apnsTokenStoreFor(polpoDir), () => apnsClientFor(this.apnsSettingsResolver?.(), polpoDir), { hints }),
        );
      }
      default:
        throw new Error(`Unknown channel type: ${config.type}`);
    }
  }
}

// ─── Utilities ──────────────────────────────────────

/**
 * Simple glob matcher for event names.
 * Supports "*" as single-segment wildcard and "**" as multi-segment.
 *
 * Examples:
 *   "task:*" matches "task:created", "task:transition", etc.
 *   "task:created" matches only "task:created"
 *   "*:*" matches all two-segment events
 */
function matchGlob(pattern: string, event: string): boolean {
  if (pattern === event) return true;
  if (pattern === "*") return true;

  // Convert glob to regex
  const regexStr = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")  // Escape regex specials
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^:]*")
    .replace(/__GLOBSTAR__/g, ".*");

  try {
    return new RegExp(`^${regexStr}$`).test(event);
  } catch {
    return false;
  }
}

/**
 * Every event of the bus (PolpoEventMap, via the catalog in `@polpo-ai/core/hook-events`).
 * Used to subscribe to concrete events matching glob patterns.
 */
function getAllEventNames(): string[] {
  return POLPO_EVENT_NAMES;
}

/** A rule pattern matches an event: exactly, or by glob unless the event fires many times a minute. */
function ruleMatches(pattern: string, event: string): boolean {
  if (pattern === event) return true;
  return !HIGH_FREQUENCY_EVENTS.has(event) && matchGlob(pattern, event);
}

/**
 * Extract TaskOutcome[] from an event payload.
 * Supports multiple event shapes:
 *   - { task: { outcomes: [...] } }              — task:transition, task:created
  *   - { report: { outcomes: [...] } }            — mission:completed
  *   - { report: { tasks: [{ outcomes: [...] }] } } — mission:completed (per-task)
 *   - { outcomes: [...] }                        — direct
 */
function extractOutcomes(data: unknown): TaskOutcome[] {
  if (!data || typeof data !== "object") return [];
  const d = data as Record<string, unknown>;

  // Direct outcomes array on the payload
  if (Array.isArray(d.outcomes) && d.outcomes.length > 0) {
    return d.outcomes as TaskOutcome[];
  }

  // task.outcomes (task lifecycle events)
  if (d.task && typeof d.task === "object") {
    const task = d.task as Record<string, unknown>;
    if (Array.isArray(task.outcomes) && task.outcomes.length > 0) {
      return task.outcomes as TaskOutcome[];
    }
  }

  // report.outcomes (mission:completed aggregated outcomes)
  if (d.report && typeof d.report === "object") {
    const report = d.report as Record<string, unknown>;
    if (Array.isArray(report.outcomes) && report.outcomes.length > 0) {
      return report.outcomes as TaskOutcome[];
    }
    // Fall back to per-task outcomes within the report
    if (Array.isArray(report.tasks)) {
      const outcomes: TaskOutcome[] = [];
      for (const t of report.tasks) {
        if (t && typeof t === "object" && Array.isArray((t as Record<string, unknown>).outcomes)) {
          outcomes.push(...(t as Record<string, unknown>).outcomes as TaskOutcome[]);
        }
      }
      if (outcomes.length > 0) return outcomes;
    }
  }

  return [];
}

// ─── JSON Condition Evaluator ───────────────────────
//
// Pure-data condition evaluator for notification rules.
// No eval(), no new Function(), no string parsing.
//
// Conditions are JSON objects:
//   { "field": "status", "op": "==", "value": "failed" }
//   { "and": [ { "field": "status", "op": "==", "value": "failed" }, { "field": "retries", "op": ">", "value": 3 } ] }
//   { "or": [ ... ] }
//   { "not": { "field": "status", "op": "==", "value": "done" } }
//   { "field": "error", "op": "exists" }

/** Evaluate a JSON condition against event data. Returns boolean. */
function evaluateCondition(condition: NotificationCondition, data: unknown): boolean {
  // Logical combinators
  if ("and" in condition) {
    return condition.and.every(c => evaluateCondition(c, data));
  }
  if ("or" in condition) {
    return condition.or.some(c => evaluateCondition(c, data));
  }
  if ("not" in condition) {
    return !evaluateCondition(condition.not, data);
  }

  // Single comparison
  const fieldValue = resolvePath(condition.field, data);

  switch (condition.op) {
    case "exists":
      return fieldValue !== undefined && fieldValue !== null;
    case "not_exists":
      return fieldValue === undefined || fieldValue === null;
    case "==":
      return fieldValue == condition.value;
    case "!=":
      return fieldValue != condition.value;
    case ">":
      return (fieldValue as number) > (condition.value as number);
    case ">=":
      return (fieldValue as number) >= (condition.value as number);
    case "<":
      return (fieldValue as number) < (condition.value as number);
    case "<=":
      return (fieldValue as number) <= (condition.value as number);
    case "includes":
      if (typeof fieldValue === "string") return fieldValue.includes(String(condition.value));
      if (Array.isArray(fieldValue)) return fieldValue.includes(condition.value);
      return false;
    case "not_includes":
      if (typeof fieldValue === "string") return !fieldValue.includes(String(condition.value));
      if (Array.isArray(fieldValue)) return !fieldValue.includes(condition.value);
      return true;
    default:
      return false;
  }
}

/**
 * Sanitize an error from a channel test/send into a user-friendly message.
 * Strips stack traces, redacts tokens/keys/URLs that match secret patterns,
 * and trims output to a single line of reasonable length.
 */
function sanitizeChannelError(err: unknown, config: NotificationChannelConfig): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  // Strip newlines / collapse whitespace
  let msg = raw.replace(/\s+/g, " ").trim();

  // Redact known secret values present in the config
  const secrets = [config.apiKey, config.botToken, config.webhookUrl, config.url, config.vapidPrivateKey]
    .filter((v): v is string => typeof v === "string" && v.length > 6);
  for (const secret of secrets) {
    if (msg.includes(secret)) {
      msg = msg.split(secret).join("***");
    }
  }
  // Generic bearer-token / xox(b|p) / re_ patterns
  msg = msg
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, "Bearer ***")
    .replace(/\bxox[abprs]-[A-Za-z0-9-]+/g, "xox***")
    .replace(/\bre_[A-Za-z0-9_]+/g, "re_***")
    .replace(/\b[0-9]{6,}:AA[A-Za-z0-9_\-]+/g, "***:***"); // telegram bot token

  // Cap length
  if (msg.length > 280) msg = `${msg.slice(0, 277)}...`;
  return msg || "Channel test failed";
}

/** Resolve a dotted property path (e.g. "task.status") on the data object. */
function resolvePath(path: string, data: unknown): unknown {
  const parts = path.split(/[.[\]]+/).filter(Boolean);
  let current: unknown = data;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
