/**
 * Vault REST API — direct CRUD for encrypted vault entries.
 *
 * POST /vault/entries — Save a vault entry (used by UI after vault_preview confirm)
 * POST /vault/entries/:agent/:service/generate — A login with a generated password (never returned)
 * DELETE /vault/entries/:agent/:service — Remove a vault entry
 *
 * This bypasses the LLM entirely — credentials go straight to the encrypted store.
 * No credentials are logged, persisted in session history, or returned in responses.
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { VaultEntry } from "@polpo-ai/core/types";
import {
  isReservedVaultOwner, generateVaultLogin, vaultLoginFillHint,
  VAULT_PASSWORD_DEFAULT_LENGTH, VAULT_PASSWORD_MAX_LENGTH, VAULT_PASSWORD_MIN_LENGTH,
} from "@polpo-ai/core/vault-store";
import {
  validateVaultEntryCredentials, vaultEntryPublicExtras, withVaultEntryExtras, VAULT_ADDRESS_FIELDS,
  type CardSpendingReader, type CardSpendOutcome,
} from "@polpo-ai/core/vault-cards";

const vaultTypeSchema = z.enum(["smtp", "imap", "oauth", "api_key", "login", "custom", "address", "card"]);

/** A card as the API shows it: never the number, never the CVV. */
const maskedCardSchema = z.object({
  label: z.string().optional(),
  brand: z.enum(["visa", "mastercard", "amex", "discover", "diners", "jcb", "unionpay", "maestro", "unknown"]),
  last4: z.string(),
  expiry: z.string().optional().describe("MM/YY"),
  cardholder: z.string().optional(),
  expired: z.boolean().optional(),
  billingAddress: z.string().optional().describe("The address entry (service) used as billing address"),
  approval: z.enum(["always", "threshold"]).describe("always: every payment asks a person; threshold: amounts below autoApproveBelow go ahead alone"),
  autoApproveBelow: z.object({ amount: z.number(), currency: z.string() }).optional(),
}).describe("Masked view of a payment card (type card)");

/** An address's fields (type address): low sensitivity, shown in full. */
const addressSchema = z.object(Object.fromEntries([["label", z.string().optional()], ...VAULT_ADDRESS_FIELDS.map((f) => [f, z.string().optional()])]) as Record<string, z.ZodOptional<z.ZodString>>)
  .describe("Address fields (type address): fullName, company, line1, line2, postalCode, city, province, country (ISO), phone, email, vatNumber (P.IVA), taxCode (codice fiscale), pec, sdiCode");

const spendOutcomes = ["pending", "approved", "filled", "fill_failed", "rejected", "expired"] as const satisfies readonly CardSpendOutcome[];
const spendRecordSchema = z.object({
  id: z.string(), at: z.string(), updatedAt: z.string().optional(),
  agent: z.string().describe("The agent that paid"), owner: z.string().describe("The card's owner"), service: z.string(),
  card: z.object({ brand: z.string(), last4: z.string(), label: z.string().optional(), expiry: z.string().optional() }),
  taskId: z.string().optional(), missionId: z.string().optional(), runId: z.string().optional(), sessionId: z.string().optional(),
  origin: z.string().optional().describe("The page's origin (merchant)"), title: z.string().optional(),
  amount: z.number().optional(), currency: z.string().optional(), reason: z.string().optional(),
  approvalId: z.string().optional(), approvedBy: z.enum(["auto", "person"]).optional(), resolvedBy: z.string().optional(),
  decisionReason: z.string().optional(), outcome: z.enum(spendOutcomes), filled: z.array(z.string()).optional(), error: z.string().optional(),
});

/** Problems of a card / address entry, as one message (never a secret value). */
function validationError(problems: string[]): string {
  return `Invalid entry: ${problems.join("; ")}`;
}

const provenanceSchema = z.object({
  kind: z.enum(["agent", "person"]).describe("agent: the agent made it (vault_create_login); person: someone through the dashboard or the API"),
  agent: z.string().optional(),
  taskId: z.string().optional(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  by: z.string().optional().describe("The person, when known"),
});

/** The person behind a request, when the instance knows it (signed-in member). */
function personOf(c: { get(key: never): unknown }): string | undefined {
  const v = c.get("polpoUserEmail" as never);
  return typeof v === "string" && v ? v.toLowerCase() : undefined;
}

/**
 * Owners starting with "$" ("$data", "$providers", ...) are system namespaces
 * written only by internal code. They are not addressable through this API,
 * and cannot be granted access via allowedAgents.
 */
const RESERVED_OWNER_ERROR = 'Vault owners starting with "$" are reserved for system use';

/** A card's billingAddress must be an address entry of the same owner. */
async function billingAddressProblem(store: { get(agent: string, service: string): Promise<VaultEntry | undefined> }, agent: string, type: string, creds: Record<string, string>): Promise<string | undefined> {
  if (type !== "card" || !creds.billingAddress) return undefined;
  const addr = await store.get(agent, creds.billingAddress).catch(() => undefined);
  if (!addr) return `billingAddress "${creds.billingAddress}" is not a vault entry of ${agent}`;
  if (addr.type !== "address") return `billingAddress "${creds.billingAddress}" is not an address entry`;
  return undefined;
}

export function vaultRoutes(getDeps: () => {
  vaultStore?: any;
  /** The agent's display name (default label "<Service> – <display name>"). */
  agentDisplayName?: (agent: string) => string | undefined | Promise<string | undefined>;
  /** The card spending log (browser_autofill payments). */
  cardSpending?: CardSpendingReader;
}): OpenAPIHono {
  const app = new OpenAPIHono();

  // POST /vault/entries — save a vault entry
  const saveEntryRoute = createRoute({
    method: "post",
    path: "/entries",
    tags: ["Vault"],
    summary: "Save vault entry",
    description: "Save credentials to the encrypted vault store. Credentials are encrypted at rest (AES-256-GCM) and never logged or persisted in chat history.",
    request: {
      body: {
        content: {
          "application/json": {
            schema: z.object({
              agent: z.string().min(1).describe("Agent name (owner)"),
              service: z.string().min(1).describe("Service name (vault key)"),
              type: vaultTypeSchema.describe("Credential type"),
              label: z.string().optional().describe("Human-readable label"),
              account: z.string().optional().describe("Logical mailbox account (groups SMTP+IMAP of the same mailbox). Optional — defaults to `service` for grouping purposes."),
              allowedAgents: z.array(z.string()).optional().describe("Other agent names allowed to use this credential (shared). Owner is always implicit and never in this list. Empty/omitted = owner-private."),
              credentials: z.record(z.string(), z.string()).describe("Key-value credential fields. address: fullName, company, line1, line2, postalCode, city, province, country (ISO 2 letters), phone, email, vatNumber, taxCode, pec, sdiCode. "
                + "card: cardholder, number, expiry (MM/YY), cvv, and optional billingAddress (an address entry of the same agent), approval (\"always\" | \"threshold\"), autoApproveBelow (amount) + autoApproveCurrency (ISO 4217). "
                + "The card number is checked (Luhn), its brand derived; number and CVV are never returned by any API after save."),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.boolean(),
              data: z.object({
                agent: z.string(),
                service: z.string(),
                type: z.string(),
                keys: z.array(z.string()),
                card: maskedCardSchema.optional(),
                address: addressSchema.optional(),
              }),
            }),
          },
        },
        description: "Vault entry saved successfully",
      },
      400: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Reserved vault owner, or an invalid card / address",
      },
      503: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Vault store not available",
      },
    },
  });

  app.openapi(saveEntryRoute, async (c) => {
    const { vaultStore } = getDeps();
    if (!vaultStore) {
      return c.json({ ok: false, error: "Vault store not available. Check POLPO_VAULT_KEY or ~/.polpo/vault.key." }, 503);
    }

    const body = c.req.valid("json");
    if (isReservedVaultOwner(body.agent) || (body.allowedAgents ?? []).some(isReservedVaultOwner)) {
      return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    }
    // Defensive: owner can't list themselves in allowedAgents (it would
    // be a no-op anyway since the owner is always implicit).
    const allowedAgents = (body.allowedAgents ?? []).filter((n: string) => n && n !== body.agent);
    // provenance: a new entry is a person's; a replaced one keeps who made it (its values are no longer generated)
    const existing: VaultEntry | undefined = await vaultStore.get(body.agent, body.service).catch(() => undefined);
    const by = personOf(c);
    const { generated: _generated, ...kept } = existing?.metadata ?? {};
    const metadata = existing?.metadata
      ? kept
      : { createdBy: { kind: "person" as const, ...(by ? { by } : {}) }, createdAt: new Date().toISOString() };
    // a card / address: validated and normalized (a replaced card keeps its stored number and CVV when not given again)
    const checked = validateVaultEntryCredentials(body.type, body.credentials, existing?.type === body.type ? { existing: existing.credentials } : {});
    if (checked.problems.length) return c.json({ ok: false, error: validationError(checked.problems) }, 400);
    if (existing?.type === "card" && body.type !== "card") {
      return c.json({ ok: false, error: "A card cannot become another type of entry: delete it and create the new one" }, 400);
    }
    const billingProblem = await billingAddressProblem(vaultStore, body.agent, body.type, checked.credentials);
    if (billingProblem) return c.json({ ok: false, error: billingProblem }, 400);
    const entry: VaultEntry = {
      type: body.type,
      ...(body.label ? { label: body.label } : {}),
      ...(body.account ? { account: body.account } : {}),
      ...(allowedAgents.length > 0 ? { allowedAgents } : {}),
      credentials: checked.credentials,
      ...(Object.keys(metadata).length ? { metadata } : {}),
    };

    await vaultStore.set(body.agent, body.service, entry);

    // Return only metadata — NEVER return credential values (a card: its masked view only)
    return c.json({
      ok: true,
      data: {
        agent: body.agent,
        service: body.service,
        type: body.type,
        keys: Object.keys(entry.credentials),
        ...(vaultEntryPublicExtras(entry) ?? {}),
      },
    }, 200);
  });

  // GET /vault/entries/:agent — list vault entries (metadata only, no credential values)
  const listEntriesRoute = createRoute({
    method: "get",
    path: "/entries/{agent}",
    tags: ["Vault"],
    summary: "List vault entries",
    description: "Returns metadata (service name, type, label, credential key names) without any secret values.",
    request: {
      params: z.object({
        agent: z.string(),
      }),
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.boolean(),
              data: z.array(z.object({
                service: z.string(),
                type: vaultTypeSchema,
                label: z.string().optional(),
                account: z.string().optional(),
                allowedAgents: z.array(z.string()).optional(),
                sharedFrom: z.string().optional().describe("Set when this entry is inherited via shared credentials. Identifies the owner agent."),
                readOnly: z.boolean().optional().describe("True for inherited entries — UI should disable edit/delete."),
                keys: z.array(z.string()),
                createdBy: provenanceSchema.optional().describe("Who created the entry (absent on entries older than provenance)"),
                createdAt: z.string().optional().describe("When it was created (ISO)"),
                rotatedAt: z.string().optional().describe("When its generated password was last rotated (ISO)"),
                rotatedBy: provenanceSchema.optional(),
                generated: z.array(z.string()).optional().describe("Keys whose values Polpo generated (never shown to a model)"),
                card: maskedCardSchema.optional(),
                address: addressSchema.optional(),
              })),
            }),
          },
        },
        description: "Vault entries metadata for the agent",
      },
      400: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Reserved vault owner",
      },
      503: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Vault store not available",
      },
    },
  });

  app.openapi(listEntriesRoute, async (c) => {
    const { vaultStore } = getDeps();
    if (!vaultStore) {
      return c.json({ ok: false, error: "Vault store not available. Check POLPO_VAULT_KEY or ~/.polpo/vault.key." }, 503);
    }

    const { agent } = c.req.valid("param");
    if (isReservedVaultOwner(agent)) {
      return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    }
    const entries: any[] = await withVaultEntryExtras(vaultStore, agent, await vaultStore.list(agent));
    return c.json({ ok: true, data: entries }, 200);
  });

  // POST /vault/entries/:agent/:service/generate — a login with a generated password
  const generateRoute = createRoute({
    method: "post",
    path: "/entries/{agent}/{service}/generate",
    tags: ["Vault"],
    summary: "Generate a login",
    description: "Create a login entry in an agent's vault with a password Polpo generates (CSPRNG; at least one lowercase, uppercase, digit and, "
      + "with symbols, one symbol without quotes, backslashes or spaces). The password is never returned: the agent fills it with "
      + "browser_fill { from_vault: \"<service>.password\" }. An existing entry is refused unless rotate is true (then only the password "
      + "changes and rotatedAt is recorded).",
    request: {
      params: z.object({ agent: z.string(), service: z.string() }),
      body: {
        content: {
          "application/json": {
            schema: z.object({
              username: z.string().optional(),
              email: z.string().optional(),
              url: z.string().optional().describe("The site (http/https)"),
              label: z.string().optional().describe("Default: \"<Service> – <agent display name>\""),
              length: z.number().int().min(VAULT_PASSWORD_MIN_LENGTH).max(VAULT_PASSWORD_MAX_LENGTH).optional().describe(`Default ${VAULT_PASSWORD_DEFAULT_LENGTH}`),
              symbols: z.boolean().optional().describe("Include symbols (default true)"),
              rotate: z.boolean().optional().describe("Replace the password of an existing login (keeps username, email and url)"),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.boolean(),
              data: z.object({
                agent: z.string(),
                service: z.string(),
                action: z.enum(["created", "rotated"]),
                keys: z.array(z.string()).describe("Credential key names (never values)"),
                label: z.string().optional(),
                fill: z.string().describe("How the agent uses the password"),
                createdBy: provenanceSchema.optional(),
                createdAt: z.string().optional(),
                rotatedAt: z.string().optional(),
              }),
            }),
          },
        },
        description: "Login generated (the password is not in the response)",
      },
      400: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "Invalid request or reserved vault owner" },
      404: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "Nothing to rotate" },
      409: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "The entry exists (pass rotate: true)" },
      503: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "Vault store not available" },
    },
  });

  app.openapi(generateRoute, async (c) => {
    const { vaultStore, agentDisplayName } = getDeps();
    if (!vaultStore) {
      return c.json({ ok: false, error: "Vault store not available. Check POLPO_VAULT_KEY or ~/.polpo/vault.key." }, 503);
    }
    const { agent, service } = c.req.valid("param");
    if (isReservedVaultOwner(agent)) return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    const body = c.req.valid("json");
    const by = personOf(c);
    const displayName = await Promise.resolve(agentDisplayName?.(agent)).catch(() => undefined);
    const r = await generateVaultLogin(vaultStore, agent, { ...body, service }, { kind: "person", ...(by ? { by } : {}) }, {
      ...(displayName ? { ownerDisplayName: displayName } : {}),
    });
    if (!r.ok) {
      const status = r.code === "exists" ? 409 : r.code === "not_found" ? 404 : 400;
      return c.json({ ok: false, error: r.error }, status);
    }
    // only names and provenance: NEVER the password
    return c.json({
      ok: true,
      data: {
        agent, service: r.service, action: r.action, keys: r.keys, ...(r.label ? { label: r.label } : {}), fill: vaultLoginFillHint(r.service),
        ...(r.metadata.createdBy ? { createdBy: r.metadata.createdBy } : {}),
        ...(r.metadata.createdAt ? { createdAt: r.metadata.createdAt } : {}),
        ...(r.metadata.rotatedAt ? { rotatedAt: r.metadata.rotatedAt } : {}),
      },
    }, 200);
  });

  // PATCH /vault/entries/:agent/:service — partially update credentials
  const patchEntryRoute = createRoute({
    method: "patch",
    path: "/entries/{agent}/{service}",
    tags: ["Vault"],
    summary: "Update vault credentials",
    description: "Partially update credential fields in an existing vault entry. Only the provided fields are merged — existing fields are preserved. Optionally update type and label.",
    request: {
      params: z.object({
        agent: z.string(),
        service: z.string(),
      }),
      body: {
        content: {
          "application/json": {
            schema: z.object({
              type: vaultTypeSchema.optional().describe("Update credential type"),
              label: z.string().optional().describe("Update human-readable label"),
              account: z.string().optional().describe("Update logical mailbox account name. Pass empty string to clear."),
              allowedAgents: z.array(z.string()).optional().describe("Replace the list of agents allowed to use this credential. Pass [] to revoke all shares (turn back into owner-private)."),
              credentials: z.record(z.string(), z.string()).optional().describe("Credential fields to add or update (merged with existing). A card's settings: approval, autoApproveBelow, autoApproveCurrency, billingAddress; its number and CVV only when replacing them."),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.boolean(),
              data: z.object({
                agent: z.string(),
                service: z.string(),
                type: z.string(),
                keys: z.array(z.string()),
                card: maskedCardSchema.optional(),
                address: addressSchema.optional(),
              }),
            }),
          },
        },
        description: "Vault entry updated successfully",
      },
      404: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Vault entry not found",
      },
      400: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Reserved vault owner",
      },
      503: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Vault store not available",
      },
    },
  });

  app.openapi(patchEntryRoute, async (c) => {
    const { vaultStore } = getDeps();
    if (!vaultStore) {
      return c.json({ ok: false, error: "Vault store not available. Check POLPO_VAULT_KEY or ~/.polpo/vault.key." }, 503);
    }

    const { agent, service } = c.req.valid("param");
    if (isReservedVaultOwner(agent)) {
      return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    }
    const existing = await vaultStore.get(agent, service);
    if (!existing) {
      return c.json({ ok: false, error: `No vault entry "${service}" for agent "${agent}".` }, 404);
    }

    const body = c.req.valid("json");
    if ((body.allowedAgents ?? []).some(isReservedVaultOwner)) {
      return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    }
    const allowedAgents = body.allowedAgents
      ? body.allowedAgents.filter((n: string) => n && n !== agent)
      : undefined;
    const nextType = body.type ?? existing.type;
    if (existing.type === "card" && nextType !== "card") {
      return c.json({ ok: false, error: "A card cannot become another type of entry: delete it and create the new one" }, 400);
    }
    // a card / address: the merged credentials are validated (and normalized) before they are stored
    let credentials = body.credentials;
    if (nextType === "card" || nextType === "address") {
      // empty values clear an address field; a card's number and CVV are kept unless given again
      const given = Object.fromEntries(Object.entries(body.credentials ?? {}).filter(([k, v]) => !(nextType === "card" && (k === "number" || k === "cvv") && !v)));
      const checked = validateVaultEntryCredentials(nextType, given, { existing: existing.credentials });
      if (checked.problems.length) return c.json({ ok: false, error: validationError(checked.problems) }, 400);
      const billingProblem = await billingAddressProblem(vaultStore, agent, nextType, checked.credentials);
      if (billingProblem) return c.json({ ok: false, error: billingProblem }, 400);
      credentials = checked.credentials;
      // fields left out by validation (cleared) go away: replace the whole record
      if (Object.keys(existing.credentials).some((k) => !(k in checked.credentials))) {
        await vaultStore.set(agent, service, {
          ...existing, type: nextType,
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(allowedAgents !== undefined ? { allowedAgents } : {}),
          credentials: checked.credentials,
        });
        const replaced = (await vaultStore.get(agent, service))!;
        return c.json({ ok: true, data: { agent, service, type: replaced.type, keys: Object.keys(replaced.credentials), ...(vaultEntryPublicExtras(replaced) ?? {}) } }, 200);
      }
    }
    const mergedKeys = await vaultStore.patch(agent, service, {
      type: body.type,
      label: body.label,
      account: body.account,
      allowedAgents,
      credentials,
    });

    const updated = (await vaultStore.get(agent, service))!;
    return c.json({
      ok: true,
      data: {
        agent,
        service,
        type: updated.type,
        keys: mergedKeys,
        ...(vaultEntryPublicExtras(updated) ?? {}),
      },
    }, 200);
  });

  // GET /vault/entries/:agent/:service — one entry (metadata; a card masked, an address in full)
  const getEntryRoute = createRoute({
    method: "get",
    path: "/entries/{agent}/{service}",
    tags: ["Vault"],
    summary: "Get vault entry",
    description: "One vault entry of an agent (its own or shared with it): metadata and key names, a card's masked view (brand, last4, expiry, cardholder, label, approval rule), an address's fields. Never a secret value.",
    request: { params: z.object({ agent: z.string(), service: z.string() }) },
    responses: {
      200: {
        content: {
          "application/json": {
            schema: z.object({
              ok: z.boolean(),
              data: z.object({
                service: z.string(), type: vaultTypeSchema, label: z.string().optional(), account: z.string().optional(),
                allowedAgents: z.array(z.string()).optional(), sharedFrom: z.string().optional(), readOnly: z.boolean().optional(),
                keys: z.array(z.string()), createdBy: provenanceSchema.optional(), createdAt: z.string().optional(),
                rotatedAt: z.string().optional(), generated: z.array(z.string()).optional(),
                card: maskedCardSchema.optional(), address: addressSchema.optional(),
              }),
            }),
          },
        },
        description: "The entry (no secret values)",
      },
      400: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "Reserved vault owner" },
      404: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "No such entry" },
      503: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "Vault store not available" },
    },
  });

  app.openapi(getEntryRoute, async (c) => {
    const { vaultStore } = getDeps();
    if (!vaultStore) return c.json({ ok: false, error: "Vault store not available." }, 503);
    const { agent, service } = c.req.valid("param");
    if (isReservedVaultOwner(agent)) return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    const meta = ((await vaultStore.list(agent)) as Array<{ service: string; type: string; sharedFrom?: string }>).find((e) => e.service === service);
    if (!meta) return c.json({ ok: false, error: `No vault entry "${service}" for agent "${agent}".` }, 404);
    const [withExtras] = await withVaultEntryExtras(vaultStore, agent, [meta]);
    return c.json({ ok: true, data: withExtras as any }, 200);
  });

  // GET /vault/cards/spending — the card spending log (browser_autofill payments)
  const spendingRoute = createRoute({
    method: "get",
    path: "/cards/spending",
    tags: ["Vault"],
    summary: "Card spending log",
    description: "Payments agents made (or tried) with vault cards through browser_autofill, newest first: when, agent, task, page origin, amount, "
      + "approval id and outcome (pending, approved, filled, fill_failed, rejected, expired). Card numbers and CVVs are never in it.",
    request: {
      query: z.object({
        agent: z.string().optional().describe("The agent that paid"),
        owner: z.string().optional().describe("The card's owner"),
        service: z.string().optional().describe("The card's vault entry"),
        taskId: z.string().optional(),
        outcome: z.enum(spendOutcomes).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional().describe("Default 100"),
      }),
    },
    responses: {
      200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.array(spendRecordSchema) }) } }, description: "Spending log" },
      503: { content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } }, description: "Spending log not available" },
    },
  });

  app.openapi(spendingRoute, async (c) => {
    const { cardSpending } = getDeps();
    if (!cardSpending) return c.json({ ok: false, error: "The card spending log is not available on this server." }, 503);
    const q = c.req.valid("query");
    const rows = await cardSpending.list({
      ...(q.agent ? { agent: q.agent } : {}), ...(q.owner ? { owner: q.owner } : {}), ...(q.service ? { service: q.service } : {}),
      ...(q.taskId ? { taskId: q.taskId } : {}), ...(q.outcome ? { outcome: q.outcome } : {}), ...(q.limit ? { limit: q.limit } : {}),
    });
    return c.json({ ok: true, data: rows }, 200);
  });

  // DELETE /vault/entries/:agent/:service — remove a vault entry
  const deleteEntryRoute = createRoute({
    method: "delete",
    path: "/entries/{agent}/{service}",
    tags: ["Vault"],
    summary: "Remove vault entry",
    request: {
      params: z.object({
        agent: z.string(),
        service: z.string(),
      }),
    },
    responses: {
      200: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.object({ removed: z.boolean() }) }) } },
        description: "Result",
      },
      400: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Reserved vault owner",
      },
      503: {
        content: { "application/json": { schema: z.object({ ok: z.boolean(), error: z.string() }) } },
        description: "Vault store not available",
      },
    },
  });

  app.openapi(deleteEntryRoute, async (c) => {
    const { vaultStore } = getDeps();
    if (!vaultStore) {
      return c.json({ ok: false, error: "Vault store not available." }, 503);
    }

    const { agent, service } = c.req.valid("param");
    if (isReservedVaultOwner(agent)) {
      return c.json({ ok: false, error: RESERVED_OWNER_ERROR }, 400);
    }
    const removed = await vaultStore.remove(agent, service);
    return c.json({ ok: true, data: { removed } }, 200);
  });

  return app;
}
