# Payment cards and addresses in the vault

Agents that buy things (a domain, a SaaS plan, supplies) or fill invoicing forms need a card and an
address. The vault holds both, and the agent fills checkout forms the way a browser's autofill does:
it names the entry, Polpo types the values into the page. A card's number and CVV never reach the
model, the logs, task results, events, the MCP connector or the dashboard after they are saved; every
card payment asks a person first, unless the card's own automatic limit allows it.

## The two entry types

Both are ordinary vault entries: encrypted at rest, owned by one agent, shareable with others
(`allowedAgents`), several per agent, each with a label.

### `address`

Billing, shipping or invoicing data. Low sensitivity: its fields are shown in listings and to the
model when the agent asks (`vault_get`), also in sandboxed runs.

| Field | Meaning |
|---|---|
| `fullName`, `company` | person and/or company (ragione sociale): at least one |
| `line1` (required), `line2` | street and number; apartment, floor, c/o |
| `postalCode`, `city` (required), `province` | CAP, city, province / region (`MI`) |
| `country` | ISO 3166 two-letter code (`IT`) |
| `phone`, `email` | contacts |
| `vatNumber` | partita IVA |
| `taxCode` | codice fiscale |
| `pec` | PEC address |
| `sdiCode` | codice destinatario (SDI) |

### `card`

| Field | Meaning |
|---|---|
| `cardholder` | name on the card (required) |
| `number` | the PAN: checked with Luhn, brand derived (Visa, Mastercard, American Express, Discover, Diners, JCB, UnionPay, Maestro). **Never returned after save** |
| `expiry` | `MM/YY` (an expired card is refused) |
| `cvv` | 3 digits (4 for American Express). Stored by owner's decision (a personal vault, not a merchant). **Never returned after save** |
| `billingAddress` | optional: the service of an `address` entry of the same agent |
| `approval` | `always` (default) or `threshold` |
| `autoApproveBelow` + `autoApproveCurrency` | with `threshold`: payments strictly below this amount, in this currency, are approved automatically |

Everywhere a card is shown (REST, MCP, chat, dashboard, agent tools) it is the masked view:
`{ label, brand, last4, expiry, cardholder, approval, autoApproveBelow?, billingAddress?, expired? }`.

**Use a dedicated virtual card.** Give agents a virtual card made for them (Revolut, Stripe Issuing,
your bank's virtual cards) with a monthly spending limit and, where the issuer allows it, a list of
allowed merchants. Never the main card. 3-D Secure confirmations still arrive on the cardholder's
phone: an agent cannot complete them alone.

Cards are added and their number / CVV changed only from the dashboard (Agent → Credentials → Add →
Card), the secure form below, or `POST /vault/entries` / `PATCH /vault/entries/{agent}/{service}`.
`set_vault_entry` refuses them (its values come from the model, so the number would pass through the
conversation); chat, MCP and REST can change a card's approval rule, threshold, billing address and label.

### The secure form in a chat: `request_vault_entry`

When an agent needs a card, a login, a key or an address its vault does not have, it calls
`request_vault_entry` (type, a suggested service name, a label, a one-line reason; for `custom`, the
field names). The chat stops and shows a card; **Fill in** opens the same form as Agent → Credentials,
which saves the entry itself (`POST /vault/entries`, encrypted at rest). The agent is told only the
entry's name, type and a masked summary (a card: brand and last 4 digits; anything else: the field
names) — what the person types never reaches the model, the chat history or the logs. An agent's
chat always saves into its own vault; Polpo's chat names the agent.

Everywhere else the form cannot be typed: over MCP the turn comes back as `pending.kind:
"vault_request"` (answer `done` once the person saved it in the web chat, the app or the dashboard,
or `cancel`); on a channel (WhatsApp, Telegram…) the agent replies that the form is in the Polpo chat.
Completions stream it as `finish_reason: "vault_request"` with a `vault_request` payload (SDK:
`VaultRequestPayload`, `stream.vaultRequest`).

## Filling a form: `browser_autofill`

Part of the browser tools (`browser_*`).

```
browser_autofill {
  entry: "billing",            // the vault entry (own or shared)
  kind: "address" | "card",
  fields?: { "vat-number": "#piva", "cc-number": "@e14" },   // explicit targets (CSS selector or snapshot ref)
  section?: "shipping" | "billing",
  amount?: 49.9, currency?: "EUR", reason?: "Annual plan",   // card: shown in the approval
  approval_id?: "…",           // card: continue with a pending approval
  wait_minutes?: 5             // card: how long to wait for the approval in this call (max 30)
}
```

Fields are found by their `autocomplete` attribute (`cc-name`, `cc-number`, `cc-exp`, `cc-exp-month`,
`cc-exp-year`, `cc-csc`, `name`, `given-name`, `family-name`, `organization`, `street-address`,
`address-line1/2`, `postal-code`, `address-level1/2`, `country`, `country-name`, `tel`, `email`, also
with `shipping` / `billing` / `section-*` prefixes) and, without one, by name, id, label and
placeholder in English and Italian: "partita IVA", "codice fiscale", "PEC", "codice destinatario /
SDI", "ragione sociale", "CAP", "provincia", "numero della carta", "scadenza", "codice di
sicurezza"… The expiry is typed the way the field asks (`MM/YY`, `MM / YY`, `MMYY`, `MM/YYYY`,
separate month and year selects); selects (country, province, month, year) get the matching option.

Values are resolved in the run (from its resolved vault) and typed with agent-browser `fill` /
`select`, the value passed as the call's secret: never on a logged command line, also on a remote
computer's browser. The tool result lists the fields filled and masked values only
(`**** **** **** 4242`, `***`).

A card also fills its billing address fields when it has one.

### Approvals for card payments

Before a card is typed, Polpo applies the card's rule:

- `always`: a request appears in Approvals (dashboard, `polpo_approvals_list` /
  `polpo_approval_resolve`, chat `list_approvals` / `approve_request`, channel buttons) with the
  agent, the card (masked), the site (page origin and title), the amount and reason when given, and
  the task. Its gate is `vault-card-payment`.
- `threshold`: an amount given, in the card's currency, strictly below the limit is approved
  automatically; anything else (no amount, another currency, at or above the limit) asks.

The tool waits for the answer (default 5 minutes). Still pending: it returns the approval id and
the agent calls `browser_autofill` again with `approval_id` (same card, same site). One approval
allows one fill. A rejection comes back with the person's note.

The request carries no `taskId` on purpose: resolving a task-bound approval moves the task (approve →
assigned, reject → back to pending). The task is in the request's payload. Approvals are always on
now, also without configured approval gates.

Task runs (separate processes) ask the server over the notification socket; only the decision
travels, never the card's secrets.

### Spending log

Every attempt is a row, per card and per agent: when, agent, card (masked), task / mission / run or
chat session, page origin and title, amount and currency, reason, approval id, approved by (`auto` or
`person`), who resolved it, outcome (`pending`, `approved`, `filled`, `fill_failed`, `rejected`,
`expired`) and the fields typed (names). Stored in `.polpo/card-spending.json` (newest 5,000 rows).
Each change emits `card-payment:changed`.

- REST: `GET /vault/cards/spending?agent&owner&service&taskId&outcome&limit`
- MCP: `polpo_vault_card_spending`; chat: `card_spending`
- React SDK: `useCardSpending({ agent | owner, service, … })`, `client.listCardSpending()`
- Dashboard: the agent's Credentials tab (per card and per agent)

## Masking

The run's masker (transcripts, logs, task results, harness output, chat tool results) hides every
card the agent can reach: the number written with or without spaces, dashes or dots becomes
`**** **** **** 1234`; the CVV next to its label (`cvv: 123`, `"cvc":"123"`, `codice di sicurezza
123`) becomes `***`. A bare 3-digit number elsewhere is left alone (masking every `123` would garble
normal output). Every browser tool's result goes through the same card masker before the model sees
it (a snapshot or `browser_get value` of a filled field), and after a fill the number and CVV fields
of the main page are rendered as dots (`-webkit-text-security`) so screenshots do not show them.
`vault_get`, `env_from_vault`, `run_with_vault` and `browser_fill from_vault` refuse a card's number
and CVV: only `browser_autofill` types them.

## Surfaces

| Surface | What |
|---|---|
| REST | `POST /vault/entries` (types `address`, `card`; validated), `PATCH /vault/entries/{agent}/{service}`, `GET /vault/entries/{agent}` and `GET /vault/entries/{agent}/{service}` (masked card, address fields), `GET /vault/cards/spending` |
| MCP | `polpo_vault_list` (masked cards, addresses), `polpo_vault_address_save`, `polpo_vault_card_settings`, `polpo_vault_card_spending`, `polpo_vault_show` (card widget) |
| Chat | `request_vault_entry` (the secure form: cards included), `set_vault_entry` (addresses), `update_vault_credentials` (card settings), `list_vault`, `card_spending` |
| Agent tools | `vault_list` / `vault_get` (masked cards, full addresses), `browser_autofill` |
| SDK | `VaultEntryMeta.card` / `.address`, `MaskedCardView`, `VaultAddress`, `CardSpendRecord`, `getVaultEntry`, `listCardSpending`, `useCardSpending` |

## Limits

- **Payment provider iframes.** Fields inside iframes are reached through the page's accessibility
  snapshot (agent-browser inlines iframes one level deep) and matched by accessible name only. Card
  forms like Stripe Elements usually expose "Card number", "MM / YY", "CVC" there and get filled;
  hosted fields that hide their accessibility tree, nested iframes, or canvas-drawn inputs cannot be
  reached: the tool says which fields it could not fill, and the agent asks a person to take control
  for that step (`request_computer_takeover`).
- **Screenshots of provider frames.** A payment provider's own iframe (e.g. Stripe Elements) cannot
  be restyled: a screenshot taken after the fill may show the number as that frame renders it. The
  tool tells the agent not to screenshot or read back the card fields; text outputs are masked anyway.
- **3-D Secure** challenges are never filled: the cardholder confirms on their phone.
- The masker catches the number and the labelled CVV, not deliberate transformations (reversing,
  splitting): it prevents accidental leaks; the model never gets the values in the first place.
