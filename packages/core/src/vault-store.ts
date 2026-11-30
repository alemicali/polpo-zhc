import type { VaultEntry, VaultEntryProvenance } from "./types.js";

/**
 * Vault owners starting with "$" are reserved system namespaces (e.g. "$data"
 * for data-source connection secrets, "$providers" for provider keys). They
 * may only be read/written by internal code — never through user- or
 * agent-facing routes and tools, and no agent may be named like one.
 */
export const RESERVED_VAULT_OWNER_PREFIX = "$";

/**
 * The application sections of the vault (all reserved by the "$" prefix): "$providers" holds custom
 * provider keys, "$data" data-source secrets; "$gateways" (model gateway keys, service = gateway id)
 * and "$oauth" (OAuth tokens, service = provider id) take the keys and logins that today come from
 * this server's environment and OAuth profiles (model-gateways.ts reservedCredentialRefFor).
 */
export const PROVIDERS_VAULT_OWNER = "$providers";
export const DATA_VAULT_OWNER = "$data";
export const GATEWAYS_VAULT_OWNER = "$gateways";
export const OAUTH_VAULT_OWNER = "$oauth";
export const APPLICATION_VAULT_OWNERS: readonly string[] = [PROVIDERS_VAULT_OWNER, DATA_VAULT_OWNER, GATEWAYS_VAULT_OWNER, OAUTH_VAULT_OWNER];

/** True when `name` is a reserved system vault namespace (e.g. "$data"). */
export function isReservedVaultOwner(name: unknown): boolean {
  return typeof name === "string" && name.trim().startsWith(RESERVED_VAULT_OWNER_PREFIX);
}

/**
 * Persistent store for encrypted agent vault credentials.
 *
 * Each agent can have multiple service entries (SMTP, OAuth, API keys, etc.).
 * All implementations MUST encrypt credentials at rest.
 *
 * Every backend (file/AES-256-GCM, PostgreSQL/pgcrypto, SQLite) must implement
 * this interface.
 */
export interface VaultStore {
  /** Get a single vault entry for an agent + service. */
  get(agent: string, service: string): Promise<VaultEntry | undefined>;

  /** Get all vault entries for an agent. */
  getAllForAgent(agent: string): Promise<Record<string, VaultEntry>>;

  /** Set (add or update) a vault entry. */
  set(agent: string, service: string, entry: VaultEntry): Promise<void>;

  /**
   * Patch (partially update) a vault entry. Merges credentials with existing ones.
   * If the entry doesn't exist, creates it (requires `type`).
   * Returns the merged credential key list.
   */
  patch(
    agent: string,
    service: string,
    partial: {
      type?: VaultEntry["type"];
      label?: string;
      /** Logical mailbox account (groups SMTP+IMAP). Pass empty string to clear. */
      account?: string;
      /** REPLACES the sharing list. Owner is implicit. Pass [] to revoke all shares. */
      allowedAgents?: string[];
      credentials?: Record<string, string>;
    },
  ): Promise<string[]>;

  /** Remove a vault entry. Returns true if found. */
  remove(agent: string, service: string): Promise<boolean>;

  /** List all services for an agent (metadata only — values masked).
   *  Includes both owner-private and inherited shared entries. Inherited
   *  entries carry `sharedFrom` (owner name) and `readOnly: true`. */
  list(agent: string): Promise<Array<{
    service: string;
    type: VaultEntry["type"];
    label?: string;
    account?: string;
    allowedAgents?: string[];
    sharedFrom?: string;
    readOnly?: boolean;
    keys: string[];
    /** Non-secret provenance (VaultEntry.metadata, flattened). */
    createdBy?: VaultEntryProvenance;
    createdAt?: string;
    rotatedAt?: string;
    rotatedBy?: VaultEntryProvenance;
    /** Keys whose values Polpo generated. */
    generated?: string[];
  }>>;

  /** Check if an agent has any vault entries. */
  hasEntries(agent: string): Promise<boolean>;

  /** Rename an agent (updates all entries for old name to new name). */
  renameAgent(oldName: string, newName: string): Promise<void>;

  /** Remove all entries for an agent. */
  removeAgent(agent: string): Promise<void>;

  /**
   * Migrate inline vault credentials from agent configs into the store.
   * Strips credential values from the agent configs (keeps type + label).
   * Returns the number of entries migrated.
   */
  migrateFromConfigs(agents: Array<{ name: string; vault?: Record<string, VaultEntry> }>): Promise<number>;
}

export {
  generateVaultPassword, generateVaultLogin, vaultLoginRequestProblems, vaultLoginFillHint, vaultPasswordLengthProblem,
  vaultMetadataAfterPatch, vaultEntryProvenanceView,
  VAULT_PASSWORD_DEFAULT_LENGTH, VAULT_PASSWORD_MIN_LENGTH, VAULT_PASSWORD_MAX_LENGTH,
  VAULT_PASSWORD_LOWER, VAULT_PASSWORD_UPPER, VAULT_PASSWORD_DIGITS, VAULT_PASSWORD_SYMBOLS, VAULT_SERVICE_PATTERN,
  type VaultLoginRequest, type VaultLoginResult, type VaultPasswordOptions,
} from "./vault-login.js";
