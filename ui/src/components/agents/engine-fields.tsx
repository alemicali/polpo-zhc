/**
 * The engine picker of an agent (agent.engine): Polpo's own, an official harness enabled in
 * Settings → Harnesses (model, permission mode, effort, budget, its own key), or the official CLI
 * signed in with a person's account (account with its sign-in status, model, permission mode,
 * effort, budget). Controlled: the agent page's Engine card and the suite roles (a model + engine
 * block for the judge, the simulated user, the generator, the reviewer) both use it. The agent page
 * also offers "External worker" (allowExternal): Polpo never runs its tasks, an outside worker does.
 */
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BrandIcon } from "@/components/shared/brand-icon";
import { VaultRefPicker } from "@/components/vault/vault-ref-picker";
import { CliAccountStatusBadge } from "@/components/config/cli-accounts-section";
import { ProviderOptionsField } from "@/components/shared/provider-options-field";
import {
  CLI_NAMES, isCliEngine, OPENCODE_AUTH_LABELS, OPENCODE_PROVIDERS, openCodeModelExample,
  type OpenCodeAuth, type OpenCodeEngineSetting, type OpenCodeProviderId, type GatewayFormat,
  type AgentCliEngine, type AgentHarnessEngine, type CliAccountView, type CliId, type CliOverview, type HarnessEffort, type HarnessesOverview, type HarnessId,
  type HarnessPermissionMode,
} from "@/lib/harnesses-api";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

export type EngineValue = AgentHarnessEngine | AgentCliEngine | "polpo" | "external";

export function EngineFields({
  value, onChange, overview, cliData, computer = "host", saved, onSignIn, allowExternal = false,
}: {
  value: EngineValue;
  onChange: (engine: EngineValue) => void;
  overview: HarnessesOverview;
  cliData: CliOverview | null;
  /** The computer the engine runs on (the CLI accounts there are offered first). */
  computer?: string;
  /** The engine saved now: its harness or CLI stays offered even when it is no longer enabled. */
  saved?: EngineValue;
  /** Opens the sign-in terminal of a CLI account. */
  onSignIn?: (account: CliAccountView) => void;
  /** Offer "External worker" (an agent's engine; not a suite role's). */
  allowExternal?: boolean;
}) {
  const savedCli = saved !== undefined && isCliEngine(saved) ? saved : undefined;
  const savedHarness = saved !== undefined && saved !== "polpo" && saved !== "external" && !isCliEngine(saved) ? saved : undefined;
  const enabled = (overview.harnesses ?? []).filter((h) => h.enabled || h.id === savedHarness?.harness);
  const cliAccounts = cliData?.accounts ?? [];
  // the CLIs with an account (or the one saved)
  const clis = (["claude", "codex"] as CliId[]).filter((c) => cliAccounts.some((a) => a.cli === c) || savedCli?.cli === c);
  const harness = value === "polpo" || value === "external" || isCliEngine(value) ? undefined : value;
  const cli = isCliEngine(value) ? value : undefined;
  const set = (patch: Partial<AgentHarnessEngine>) => harness && onChange({ ...harness, ...patch });
  const setCli = (patch: Partial<AgentCliEngine>) => cli && onChange({ ...cli, ...patch });
  // the accounts usable here: that CLI's, on this computer
  const usable = cli ? cliAccounts.filter((a) => a.cli === cli.cli && a.computer === computer) : [];
  const chosen = cli ? (cli.account ? cliAccounts.find((a) => a.id === cli.account) : usable.length === 1 ? usable[0] : undefined) : undefined;

  return (
    <>
      <select
        aria-label="Engine" className={selectClass}
        value={cli ? `cli:${cli.cli}` : value === "external" ? "external" : harness?.harness ?? "polpo"}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "polpo") onChange("polpo");
          else if (v === "external") onChange("external");
          else if (v.startsWith("cli:")) onChange({ type: "cli", cli: v.slice(4) as CliId });
          else onChange({ harness: v as HarnessId });
        }}
      >
        <option value="polpo">Polpo</option>
        {enabled.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
        {clis.map((c) => <option key={c} value={`cli:${c}`}>{CLI_NAMES[c]}</option>)}
        {(allowExternal || value === "external") && <option value="external">External worker (outside Polpo)</option>}
      </select>
      {cli && (
        <>
          <BrandIcon name={cli.cli === "claude" ? "claude-code" : "codex"} size={16} />
          <select aria-label="CLI account" className={selectClass} value={cli.account ?? ""} onChange={(e) => setCli({ account: e.target.value || undefined })}>
            <option value="">{usable.length === 1 ? `Account: ${usable[0]!.label || usable[0]!.id}` : "Choose an account"}</option>
            {cliAccounts.filter((a) => a.cli === cli.cli).map((a) => (
              <option key={a.id} value={a.id}>{a.label || a.id} · {a.owner}{a.computer !== computer ? ` (on ${a.computer})` : ""}</option>
            ))}
          </select>
          {chosen && <CliAccountStatusBadge account={chosen} />}
          {chosen?.manageable && !chosen.report?.status?.signedIn && onSignIn && (
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => onSignIn(chosen)} data-testid="agent-cli-signin">Sign in</Button>
          )}
          <Input className="h-8 w-44 text-xs" placeholder="Model (default: the CLI's)" value={cli.model ?? ""}
            onChange={(e) => setCli({ model: e.target.value.trim() || undefined })} aria-label="CLI model" />
          <select aria-label="CLI permission mode" className={selectClass} value={cli.permissionMode ?? "allow-all"} onChange={(e) => setCli({ permissionMode: e.target.value as HarnessPermissionMode })}>
            <option value="allow-all">Works unattended (allow all)</option>
            <option value="allow-edits">Edits only</option>
            <option value="allow-reads">Read only</option>
          </select>
          <select aria-label="CLI effort" className={selectClass} value={cli.effort ?? ""} onChange={(e) => setCli({ effort: (e.target.value || undefined) as HarnessEffort | undefined })}>
            <option value="">Default effort</option>
            {(["low", "medium", "high", "xhigh", "max"] as const).map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
          {cli.cli === "claude" && (
            <Input className="h-8 w-32 text-xs" type="number" min={0} step={0.5} placeholder="Budget $/run" value={cli.maxBudgetUsd ?? ""}
              onChange={(e) => setCli({ maxBudgetUsd: e.target.value ? Number(e.target.value) : undefined })} aria-label="CLI budget per run (USD)" />
          )}
        </>
      )}
      {harness && <BrandIcon name={harness.harness} size={16} />}
      {harness && (
        <>
          {harness.harness === "opencode" && <OpenCodeUpstreamFields value={harness.openCode} onChange={(openCode) => set({ openCode })} />}
          <Input className="h-8 w-56 text-xs" placeholder={harness.openCode ? `Model (required, e.g. ${harness.openCode.auth === "ai-gateway" ? "moonshotai/kimi-k3" : openCodeModelExample(harness.openCode)})` : `Model (default: ${overview.harnesses.find((h) => h.id === harness.harness)?.model ?? (harness.harness === "opencode" ? "the setting's" : "the runtime's")})`}
            value={harness.model ?? ""} onChange={(e) => set({ model: e.target.value.trim() || undefined })} aria-label="Harness model" />
          <select aria-label="Permission mode" className={selectClass} value={harness.permissionMode ?? ""} onChange={(e) => set({ permissionMode: (e.target.value || undefined) as HarnessPermissionMode | undefined })}
            title="What the runtime's own tools (shell, file edits) may do without asking. From its autonomy: Polpo's autonomy level decides, and asks you when the level says so.">
            <option value="">From its autonomy</option>
            <option value="allow-all">Works unattended (allow all)</option>
            <option value="allow-edits">Edits only</option>
            <option value="allow-reads">Read only</option>
          </select>
          <select aria-label="Effort" className={selectClass} value={harness.effort ?? ""} onChange={(e) => set({ effort: (e.target.value || undefined) as HarnessEffort | undefined })}>
            <option value="">Default effort</option>
            {(["low", "medium", "high", "xhigh", "max"] as const).map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
          <Input className="h-8 w-32 text-xs" type="number" min={0} step={0.5} placeholder="Budget $/run" value={harness.maxBudgetUsd ?? ""}
            onChange={(e) => set({ maxBudgetUsd: e.target.value ? Number(e.target.value) : undefined })} aria-label="Budget per run (USD)" />
          <Input className="h-8 w-36 text-xs" type="number" min={0} max={100} step={1}
            placeholder={`Loop guard (${harness.harness === "opencode" ? "3" : "off"})`} value={harness.loopGuardSteps ?? ""}
            title="Close a turn after this many model steps in a row without a tool call (the model repeating its final answer). 0: off"
            onChange={(e) => set({ loopGuardSteps: e.target.value === "" ? undefined : Math.max(0, Math.min(100, Math.round(Number(e.target.value)))) })} aria-label="Loop guard steps" />
          {(() => {
            // its own upstream has its own key (above)
            if (harness.openCode) return null;
            const s = overview.harnesses.find((h) => h.id === harness.harness);
            // its own key replaces an API key or a gateway key (not Bedrock / Vertex, not a keyless gateway;
            // OpenCode's Bedrock API key is a key too)
            const can = s?.auth && (s.auth !== "bedrock" || harness.harness === "opencode") && s.auth !== "vertex" && s.gateway?.authScheme !== "none";
            return can || harness.credentialRef ? (
              <div className="w-64" title="This agent's own key (cost separation): replaces the harness's key for its runs">
                <VaultRefPicker value={harness.credentialRef} onChange={(ref) => set({ credentialRef: ref ?? undefined })} requiredKeys={["apiKey"]}
                  placeholder="Own key (optional): the harness's" aria-label="Agent's own harness key" />
              </div>
            ) : null;
          })()}
        </>
      )}
    </>
  );
}

/**
 * OpenCode: the agent's own upstream (engine.openCode) instead of the instance's OpenCode setting,
 * e.g. the Vercel AI Gateway for one test agent while the others stay on the instance's gateway.
 */
function OpenCodeUpstreamFields({ value, onChange }: { value: OpenCodeEngineSetting | undefined; onChange: (v: OpenCodeEngineSetting | undefined) => void }) {
  const patch = (p: Partial<OpenCodeEngineSetting>) => value && onChange({ ...value, ...p });
  const gw = value?.gateway ?? {};
  return (
    <>
      <select aria-label="OpenCode upstream" className={selectClass} value={value?.auth ?? ""} data-testid="agent-opencode-upstream"
        title="Where this agent's model requests go: the instance's OpenCode setting, or its own upstream"
        onChange={(e) => {
          const auth = e.target.value as OpenCodeAuth | "";
          if (!auth) return onChange(undefined);
          const credentialRef = value?.credentialRef ?? value?.gateway?.credentialRef;
          onChange({
            auth,
            ...(credentialRef ? { credentialRef } : {}),
            ...(auth === "api-key" ? { provider: (value?.provider ?? "openrouter") as OpenCodeProviderId } : {}),
            ...(auth === "gateway" ? { gateway: { format: "openai-chat" as GatewayFormat, baseUrl: value?.gateway?.baseUrl ?? "", authScheme: "bearer" as const } } : {}),
            ...(auth === "bedrock" ? { bedrock: { region: value?.bedrock?.region ?? "us-east-1" } } : {}),
          });
        }}
      >
        <option value="">Upstream: the instance's</option>
        {(Object.keys(OPENCODE_AUTH_LABELS) as OpenCodeAuth[]).map((a) => <option key={a} value={a}>Own: {OPENCODE_AUTH_LABELS[a]}</option>)}
      </select>
      {value?.auth === "api-key" && (
        <select aria-label="OpenCode provider" className={selectClass} value={value.provider ?? ""} onChange={(e) => patch({ provider: e.target.value as OpenCodeProviderId })}>
          {OPENCODE_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      )}
      {value?.auth === "bedrock" && (
        <Input className="h-8 w-32 text-xs" placeholder="AWS region" value={value.bedrock?.region ?? ""}
          onChange={(e) => patch({ bedrock: { region: e.target.value.trim() } })} aria-label="OpenCode Bedrock region" />
      )}
      {value?.auth === "gateway" && (
        <>
          <Input className="h-8 w-64 text-xs" placeholder="Gateway base URL (…/v1)" value={gw.baseUrl ?? ""}
            onChange={(e) => patch({ gateway: { ...gw, baseUrl: e.target.value.trim() } })} aria-label="OpenCode gateway base URL" />
          <select aria-label="OpenCode gateway format" className={selectClass} value={gw.format ?? "openai-chat"} onChange={(e) => patch({ gateway: { ...gw, format: e.target.value as GatewayFormat } })}>
            <option value="openai-chat">Chat Completions</option>
            <option value="openai-responses">Responses</option>
            <option value="anthropic">Anthropic Messages</option>
          </select>
        </>
      )}
      {value && (
        <div className="w-64" title="The key of this agent's own upstream (a vault entry, never the key)">
          <VaultRefPicker value={value.credentialRef ?? value.gateway?.credentialRef} requiredKeys={["apiKey"]}
            onChange={(ref) => {
              const { credentialRef: _drop, ...rest } = value;
              const g = rest.gateway ? (() => { const { credentialRef: _g, ...x } = rest.gateway!; return x; })() : undefined;
              onChange({ ...rest, ...(g ? { gateway: g } : {}), ...(ref ? { credentialRef: ref } : {}) });
            }}
            placeholder={value.auth === "ai-gateway" ? "AI Gateway key (vault)" : "Key (vault)"} aria-label="OpenCode upstream key" />
        </div>
      )}
      {value && (
        <ProviderOptionsField className="w-full max-w-md text-xs" value={value.providerOptions} testId="agent-opencode-provider-options"
          label="Own upstream · provider options (JSON)"
          onChange={(providerOptions) => {
            const { providerOptions: _drop, ...rest } = value;
            onChange({ ...rest, ...(providerOptions ? { providerOptions } : {}) });
          }} />
      )}
    </>
  );
}
