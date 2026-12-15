# Connectors: external apps over MCP

Connectors link a Polpo workspace to the apps people already use (Linear, Notion, GitHub, Slack, Stripe, Sentry, Gmail, Google Calendar and Drive, HubSpot, any custom MCP server), the way Claude's connectors do. Polpo is the [MCP](https://modelcontextprotocol.io) *client*: a connector is configured once for the workspace, and the agents it is granted to (and Polpo itself) get its tools.

(For the opposite direction, Polpo as an MCP *server* that Claude, ChatGPT or Cursor connect to, see [mcp.md](mcp.md).)

## How it works

- A connector is a remote MCP server (Streamable HTTP, falling back to SSE automatically; or legacy SSE), or a local process (stdio, admin only).
- Its tools appear to the model as `mcp__<connector>__<tool>` (only `a-z A-Z 0-9 _ -`, at most 64 characters; long names end with a short hash). Parameters are the server's own JSON Schema.
- **Who may use it** is set on the connector: `access.agents` (agent names, or `"*"` for every agent) and `access.polpo` (Polpo's chat). New connectors default to Polpo only; grant agents explicitly.
- **Who it belongs to** is its `scope` (see [below](#organization-and-personal-connectors)): the organization's (the default) or one agent's own (a personal mailbox), which only that agent can ever use.
- **Which tools** of a granted connector an agent gets is set on the agent: `connectorTools` (see [below](#choosing-an-agents-tools)). By default, all of them.
- An agent with `allowedTools` gets a connector's tools only when its list matches them: `mcp__*` (every connector granted to it), `mcp__linear__*` (one connector), or exact names such as `mcp__linear__create_issue`. Agents without `allowedTools` get every tool of the connectors granted to them.
- **Per-tool policy** (`toolPolicy`): `"off"` hides a tool from everyone; `"ask"` is reserved for asking the person before the call runs (today it behaves like `"allow"`); `"allow"` is the default.
- Connections are opened lazily and reused; tool lists are cached for 5 minutes and refreshed when the server announces a change. Tool calls time out after 60 s (`toolTimeoutMs` per connector, or `settings.connectors.toolTimeoutMs`). Results over 100 KB of text are cut, with a note telling the model to ask for less.
- A connector that cannot connect never breaks a chat or a task: it is skipped, its status records why, and the agent's prompt says it is unavailable.
- Status (`connected`, `needs_auth`, `needs_reauth`, `error`, `disabled`, …) is announced as the `connector:changed` event (SSE, hooks).

## Gmail attachments and files into connector tools

Google's Gmail MCP reads messages but cannot fetch their attachments. Polpo adds one tool of its own to every Gmail connector, listed and governed like the server's (tool policy, `connectorTools`, `allowedTools`, a task's connector scope):

- `mcp__<gmail connector>__download_attachment { message_id, filename?, attachment_index? }`: Polpo calls the Gmail REST API with the connector's own OAuth token (`gmail.readonly` is among the catalog's scopes; refreshed when expired) and saves the attachment, up to 20 MB, under the agent's tool output dir (`<output>/tool-output/attachments/…`; Polpo's chat: `.polpo/tmp/connector-files/…`). With no name and several attachments it lists them.

To hand a file to a connector tool that takes base64 (a printer's `data_base64`, an upload), the agent passes the string `$file:<path>`: Polpo replaces it with the file's content before the call. The path is resolved like the agent's file tools and must be inside its allowed paths (Polpo's chat: only its own connector files); 20 MB in all per call. Example, printing a Vinted label: `download_attachment { message_id }` → `print_document { source: { data_base64: "$file:/…/Vinted-Label.pdf" }, … }`.

## Images from connector tools in chats

A connector tool can return images (MCP `ImageContent`, or an image `resource`): a 3D printer's `camera_snapshot`, a screenshot, a chart. In a task run the agent gets them as image content. In a **chat** (Polpo's chat, an agent's chat, an agent endpoint's chat, and the Telegram / WhatsApp Business conversations served by the same pipeline):

- each image is saved in the instance's media log as a `capture` entry (see [media.md](media.md#captures-images-connector-tools-return-in-chats)): no model, no cost, `model` `connector:<id>/<tool>`, the chat's caller and session;
- the tool result the model reads names each one instead of `[image image/jpeg]`: `[image 1 (image/jpeg): media img_…#0 — shown to the person in this chat; file .polpo/media/images/img_…/0.jpg]`;
- a model that takes images (pi-ai `Model.input` includes `"image"`) also gets the images themselves with the tool result, so it can say what it sees; other models get the text only;
- the person sees them on the tool call: the SSE `tool_call` chunk with the result carries `images: [{ mediaId, index, url, mimeType }]`, kept with the stored message (`toolCalls[].images`), and the dashboard chat shows the thumbnails (a click opens the Media page).

In a Telegram or WhatsApp Business chat the person sees nothing until the image is sent there: the text tells the model to send it by its media ref, which `telegram_send_media` (`file: "img_…#0"`), `send_message` (`files`) and `wabiz_send_media` (`path`) accept (they never read `.polpo` otherwise). An agent endpoint's channel chat cannot send files: the text says the person does not see it.

## Adding a connector

From the dashboard (**Connectors** in the sidebar: browse the catalog, connect, choose who can use each connector and set per-tool policy; an agent's **Tools & Skills** tab grants or revokes its connectors), from Polpo's chat ("connect Linear", "give Marco access to Notion"), or with the API:

```bash
# from the catalog (OAuth with dynamic registration: nothing to set up)
curl -X POST $POLPO/api/v1/connectors -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"catalogId": "linear", "access": {"agents": ["pm"], "polpo": true}}'
curl -X POST $POLPO/api/v1/connectors/linear/oauth/start -H "Authorization: Bearer $KEY"
# → {"data": {"authorizationUrl": "https://mcp.linear.app/authorize?..."}}: open it in a browser

# a custom server with a token
curl -X POST $POLPO/api/v1/connectors -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name": "Internal tools", "url": "https://tools.example.com/mcp", "auth": {"type": "bearer"}, "secrets": {"bearerToken": "…"}, "access": {"agents": "*"}}'
```

Auth types: `none`, `bearer` (a token), `headers` (secret headers, e.g. `{"secrets": {"headers": {"X-Api-Key": "…"}}}`), `oauth`.

Catalog entries with a per-account URL (`urlTemplate`, e.g. `https://mcp.dev.azure.com/{organization}`) need `url` with your own value; entries with `variants` (EU, sandbox…) take the variant's URL as `url`.

### API

| Method | Path | |
|---|---|---|
| `GET` | `/api/v1/connectors` | List: status, tool count, access, and which secrets are set (never their values) |
| `POST` | `/api/v1/connectors` | Create (`catalogId` or `url`/`transport`, `auth`, `access`, `scope`, `toolPolicy`, `toolTimeoutMs`, `secrets`) |
| `GET` | `/api/v1/connectors/catalog` | The catalog, this instance's redirect URI, the OAuth apps |
| `GET` / `PUT` / `DELETE` | `/api/v1/connectors/oauth-apps[/:app]` | Shared OAuth apps (`{ clientId, clientSecret }`; the secret is write-only) |
| `GET` / `PATCH` / `DELETE` | `/api/v1/connectors/:id` | Read, change (secrets write-only; `scope` org ↔ agent, answering `droppedAgents`), remove (revokes when possible, deletes the secrets) |
| `POST` | `/api/v1/connectors/:id/test` | Connect and list the tools |
| `GET` | `/api/v1/connectors/:id/tools` | The tools (`?refresh=1`), with their policy |
| `POST` | `/api/v1/connectors/:id/oauth/start` | `{ authorizationUrl }` to open (or `{ authorized: true }`) |
| `POST` | `/api/v1/connectors/:id/disconnect` | Revoke (best effort) and forget the OAuth tokens |
| `POST` | `/api/v1/connectors/discover` | `{ url }`: how to connect to an MCP server (transport, sign-in options with the recommended one, scopes, name, icon). Nothing is stored |
| `GET` | `/api/v1/connectors/:id/icon` | A custom connector's icon (`?theme=dark` for its dark variant); `404` when it has none |
| `POST` | `/api/v1/connectors/:id/icon/refresh` | Look a custom connector's icon up again |
| `PUT` / `DELETE` | `/api/v1/connectors/:id/icon` | Set your own icon (`{ url }` or `{ dataUri }`), or go back to the discovered one |
| `GET` | `/api/v1/connectors/oauth/callback` | **Public**: where the browser comes back (single-use state) |
| `GET` | `/api/v1/connectors/oauth/client-metadata.json` | **Public**: this instance's OAuth Client ID Metadata Document |

### Polpo's tools

`connectors_list` (status, tools, who may use them, where a custom connector's icon came from; `catalog: true` or `search` for the catalog), `connector_add` (catalog id or custom URL, probed first to pick the transport, sign-in, scopes and name; `detect_only: true` only reports how to connect; for OAuth it returns the link the person opens; a token or an OAuth app's secret is entered by the person from a setup link, never in chat, and Polpo waits with `setup_wait`), `connector_connect` (a fresh link after `needs_reauth`), `connector_update_access`, `connector_remove` (only with `confirm: true`, after the person agreed); on demand (group `connectors`): `connector_catalog`, `connector_update` (name, on/off, tool policy), `connector_test`, `connector_disconnect`. Which tools of a connector an agent gets: `add_agent` / `update_agent` `connectorTools`. Polpo cannot add local (stdio) connectors.

## Organization and personal connectors

Every connector has a scope:

- **`{ "kind": "org" }`** (the default; a connector without `scope`, such as every connector made before scopes existed, is the organization's): its `access.agents` decides which agents may use it, any of them or `"*"`.
- **`{ "kind": "agent", "agent": "nina" }`**: Nina's own connector (her mailbox, her calendar). Only Nina can ever use its tools:
  - `access.agents` is `["nina"]` (on) or `[]` (off), never another agent nor `"*"`. Creating or changing one to enable it for anyone else is refused with **400** ("This connector belongs to agent "nina": it cannot be enabled for …"), on every path: the API, Polpo's `connector_update_access` / `connector_update`, MCP `polpo_connector_update`, an agent test's "grant access" fix, a hosted server's install access.
  - It is enforced where tools are handed out too (`connectorGrants`): even if `connectors.json` is edited by hand to list other agents, no other agent gets its tools, sees it in its prompt, finds it with progressive `tools_search`, or can name it in a task's `toolScope` (the scope check says it belongs to Nina).
  - It never shows on another agent's page, in `connectors_list { agent }` / `polpo_connectors_list { agent }` for another agent, nor among the connectors offered to grant to another agent.
  - New ones default to `access: { agents: ["nina"], polpo: false }`; `access.polpo` stays editable.
  - Its secrets stay where every connector's are (the vault, owner `$connectors`, service = connector id).

Changing the scope is an explicit update (`PATCH /api/v1/connectors/:id { "scope": … }`):

- **org → agent** keeps only the owner in `access.agents` (if it had it, or `"*"`); every other agent loses it, and the answer lists them: `{ "ok": true, "data": {…}, "droppedAgents": ["claudio", "bob"] }` (`["*"]` when it was open to every agent).
- **agent → org** keeps `access` as it is; other agents can then be granted.
- `scope.agent` must name an existing agent.

```bash
# Nina's own Gmail
curl -X POST $POLPO/api/v1/connectors -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"catalogId": "gmail", "name": "Mail Nina", "scope": {"kind": "agent", "agent": "nina"}}'
# make an existing one hers (the other agents lose it)
curl -X PATCH $POLPO/api/v1/connectors/mail-nina -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"scope": {"kind": "agent", "agent": "nina"}}'
```

Surfaces: the connector's settings on the **Connectors** page have **Belongs to** (Organization, or an agent: personal) and, for a personal connector, list only its owner under who can use it; its card reads "Nina · personal · …". On an **agent's page** (Tools → Connectors) there are two tabs: **Enabled** (the connectors it can use) and **Available** (every organization connector not enabled for it, plus its own personal ones not enabled); each row has an **Org** or **Personal** chip and a switch that enables or disables it for the agent (the connector's access); another agent's personal connectors never show. MCP: `polpo_connector_add` / `polpo_connector_update` take `owner` (an agent's name; `null` on update = back to the organization; the update result has `dropped_agents`), and `polpo_connectors_list` items carry `scope` (`org` / `agent`) and `owner`. Polpo's chat uses `connector_add` / `connector_update` with `owner`. SDK: `Connector.scope`, `client.createConnector({ …, scope })`, `client.updateConnector(id, { scope })`; React `connectorOwner(c)`, `connectorEnabledFor(c, agent)` and `useConnectors({ agent })` follow the same rule. The MCP agent card marks an agent's own connectors as Personal.

## Per-identity connectors (each agent and person with its own accounts)

The third kind of connector: **`{ "kind": "identity", "fallback"?: boolean }`**. The app is defined **once** for the organization (server, OAuth client or setup, tool policy, who may use it), and each **identity** connects **its own accounts** to it:

- an **agent** (`"agent:nina"`), when it is among the connector's `access.agents` (or `"*"`);
- a **person** who chats with Polpo (`"person:ada@acme.com"`, the signed-in member; `"person:_shared"` on an instance without sign-in), when `access.polpo` is true;
- the **organization** (`"org"`): the optional shared **fallback** account, used only by identities that have no account of their own, and only when `scope.fallback` is `true` (off by default).

Each account has a **label** its owner picks it by (Nina: `sitoinchat` and `personale`; unique per identity, case-insensitive), its own credentials (OAuth tokens and registered client, or token / header values: in the vault, owner `$connectors`, service `<connector>~<account id>`, never shown to an agent nor returned by the API), its own connection status and signed-in `account`, and one account per identity is its **default** (the first one it connects; any can be made the default).

**At run time** the tools keep **one set of names per connector** (`mcp__mail__send`, the same for every identity), so a skill or playbook says "use Mail" or "Mail, account sitoinchat" and works for any identity that has such an account. Polpo resolves the caller — the agent running (its engine, its chat, a Claude Code / Codex / OpenCode harness through the host tools), or the person chatting with Polpo — and uses its **default** account; every tool of the connector takes an optional **`account`** argument (the label; `polpo_account` when the server's tool already has an `account` parameter) to pick **another of the caller's own** accounts. The account is resolved on every call on the server (`ConnectorManager.callAs`, from the current configuration), so an identity can never use another identity's account, whatever label or id it passes; besides its own it only reaches the organization's fallback account, when that is on. A caller without an account gets the tools anyway (from the last listing of the connector) and a clear error when it uses one: `Mail (mail) is per identity and agent bob has no account on it. A person connects one in Settings → Connectors → Mail → Accounts (or on the agent's page); then try again.` The prompt's Connectors section lists the caller's own accounts (default first, status), or says it has none.

**Sessions.** Each (connector, account) has its own MCP client, created lazily the first time the account is used, with that account's credentials, and the connector's usual rules: connect and tool timeouts, one reconnect after a dropped session, OAuth refresh on 401 and `needs_reauth` when it fails (on the account), `notifications/tools/list_changed`. Changing the connector closes every account's session; changing an account's token closes that one.

**Accounts are connected by a person.** An agent never signs in by itself: a person connects the agent's account (an OAuth link to open, or the token entered in the dashboard); secrets never go through a chat or MCP.

```bash
# one Mail connector for the app, per identity
curl -X POST $POLPO/api/v1/connectors -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"catalogId": "gmail", "name": "Mail", "scope": {"kind": "identity"}, "access": {"agents": ["nina", "luca"], "polpo": true}}'
# Nina's "sitoinchat" account, then the link to sign it in
curl -X POST $POLPO/api/v1/connectors/mail/accounts -d '{"identity": "agent:nina", "label": "sitoinchat"}' …
curl -X POST $POLPO/api/v1/connectors/mail/accounts/acc-1a2b3c4d5e/oauth/start …   # → {"authorizationUrl": "…"}
# my own account ("me" = the signed-in person calling)
curl -X POST $POLPO/api/v1/connectors/mail/accounts -d '{"identity": "me", "label": "personale"}' …
# the organization's shared fallback, and turn the fallback on
curl -X POST $POLPO/api/v1/connectors/mail/accounts -d '{"identity": "org", "label": "info"}' …
curl -X PATCH $POLPO/api/v1/connectors/mail -d '{"scope": {"kind": "identity", "fallback": true}}' …
```

API (`/api/v1/connectors/:id/…`): `GET accounts?identity=` (`agent:<name>`, `person:<email>`, `org`, `me`), `POST accounts` `{ identity, label, default?, secrets?: { bearerToken | headers } }`, `PATCH accounts/:account` `{ label?, default: true?, secrets? }`, `DELETE accounts/:account` (revokes and deletes its secrets; the identity's next account becomes its default), `POST accounts/:account/oauth/start`, `POST accounts/:account/test`, `POST accounts/:account/disconnect`; `GET /connectors` and `GET /connectors/:id` carry `accounts` (each with `identityLabel`, which secrets are set and `isMe: true` on the calling person's own accounts), `accountSummary` `{ total, connected }` and a `status` derived from the accounts (`connected` when every account is, `partial` when only some are, else the most telling problem — `needs_reauth`, `needs_auth`, `error` — and `disconnected` without accounts; `disabled` when off); `GET /connectors` also returns `me` `{ identity: "person:<email>" | "person:_shared", email?, signedIn }` (who `"me"` is). The OAuth callback is the same (`?connected=<id>&account=<account id>`). A per-identity connector has no token or sign-in of its own (connector-level `oauth/start` / `disconnect` → 400), cannot be a local (stdio) server, and its scope cannot change to org / agent (nor the other way: import instead).

### Converting separate connectors into accounts

Connectors made before (one per account: `gmail`, `gmail-2`, `mail-nina`…) keep working unchanged. To merge one into a per-identity connector of the **same app** (same catalog entry, or same server URL; same sign-in kind and OAuth client), import it explicitly — nothing converts by itself:

```bash
curl -X POST $POLPO/api/v1/connectors/mail/accounts/import -H 'content-type: application/json' \
  -d '{"from": "mail-nina", "label": "sitoinchat"}' …
# → {"data": {"account": {"identity": "agent:nina", "label": "sitoinchat", "importedFrom": "mail-nina", …},
#             "source": {"id": "mail-nina", "removed": true}, "renamed": {"from": "mcp__mail-nina__*", "to": "mcp__mail__* (account \"sitoinchat\")"}}}
```

**In one step** — make the per-identity connector itself from an existing one, which becomes its first account:

```bash
curl -X POST $POLPO/api/v1/connectors/mail-nina/convert -H 'content-type: application/json' \
  -d '{"id": "mail", "name": "Mail", "label": "sitoinchat"}' …
# → the new per-identity connector "mail" (same server, sign-in, OAuth client and shared secrets, tool policy, timeout, access
#   plus the new account's identity) with Nina's account "sitoinchat"; mail-nina is gone
```

`id` defaults to the catalog id (else the name), made unique; `identity`, `label` and `removeSource` work as for import, `fallback` turns the fallback on. If the import fails, the new connector is removed and the source stays as it was. MCP: `polpo_connector_account_import { as_new: true, id, from, … }`; SDK `client.convertConnectorToIdentity(id, input)`.

Its credentials (tokens and registered client, or token / header values) move to the new account, which keeps the signed-in account and status: nobody signs in again. `identity` defaults to the source's owner (an agent's own connector) and is required for an org connector; `label` defaults to its signed-in account, else its name. The source is then deleted **without revoking** its tokens (they moved), or with `removeSource: false` turned off instead. Tool names change (`mcp__mail-nina__…` → `mcp__mail__…` with that account), so update skills, playbooks and `connectorTools` selections that named the old ones.

**Surfaces.** MCP: `polpo_connector_add { per_identity: true, fallback? }`, `polpo_connector_update { fallback }`, `polpo_connectors_list` (scope `identity`, `fallback`, `accounts`; with `agent`, only that agent's accounts and the fallback), `polpo_connector_accounts`, `polpo_connector_account_add` (returns the sign-in link or the setup link for the token), `polpo_connector_account_update` (label, default), `polpo_connector_account_connect`, `polpo_connector_account_disconnect` and `polpo_connector_account_remove` (with `confirm`), `polpo_connector_account_import` (with `confirm`); the MCP agent card shows an agent's per-identity connectors with only its own accounts. Polpo's chat: the same as `connector_accounts`, `connector_account_add`, `connector_account_update`, `connector_account_connect`, `connector_account_disconnect`, `connector_account_remove`, `connector_account_import` (on demand, group `connectors`; `"me"` is the person chatting). SDK: `Connector.accounts`, `ConnectorAccount`, `client.getConnectorAccounts`, `addConnectorAccount`, `updateConnectorAccount`, `removeConnectorAccount`, `startConnectorAccountOAuth`, `testConnectorAccount`, `disconnectConnectorAccount`, `importConnectorAccount`, `convertConnectorToIdentity`; React `useConnectorAccounts(id, { identity })`, `isIdentityConnector(c)`, `connectorAccountsFor(c, identity, withFallback)`. Dashboard: the type selector Org / Personal / Per identity, the per-identity connector's Accounts section (identities and their accounts, status, default, add account, fallback, import) and, on the agent page, the agent's own accounts with an **Identity** chip. Agent tests check the agent's own account (or the fallback).

## Several accounts of the same service

One catalog app can be connected more than once: two Gmail inboxes, one inbox per agent, a staging and a production Linear workspace. Each account is a separate connector with its own id, OAuth tokens (or key), name, access and tool policy. (For one connector whose accounts each agent and person connects for itself, with stable tool names, see [per-identity connectors](#per-identity-connectors-each-agent-and-person-with-its-own-accounts).)

- **Ids.** The first one takes the catalog id (`gmail`); adding the same `catalogId` again gives the next free one: `gmail-2`, `gmail-3`… Its tools are `mcp__gmail-2__<tool>`, so `allowedTools` and `connectorTools` can target one account (`mcp__gmail-2__*`).
- **Names.** Give each account a name that says which it is ("Gmail – info@lumea.dev"). Without a `name`, a second account is called "Gmail 2" (never the same name as the first). Rename any connector from its sheet (pencil next to the name), with `PATCH /api/v1/connectors/:id { "name": "…" }`, `polpo_connector_update { id, name }` or Polpo's `connector_update`.
- **Account.** When the sign-in's token response includes an OpenID `id_token` (no extra scope is requested for it), its email (or `preferred_username`) is stored as the connector's `account`; the dashboard then offers it as the name. Without an `id_token` (Linear, GitHub, Slack, Notion…), after a successful connection Polpo looks for an obvious identity tool among the connector's tools (`whoami`, `get_me`, `get_current_user`, `auth_test`…, also with a server prefix such as `slack_auth_test`): only one that needs no argument, is not marked destructive or non-read-only, and is not turned off. It calls it once (5 s at most) and stores the email, else the username, it returns as `account`; a failure, or no such tool, leaves it unknown, and a known account is never asked again. Google Workspace MCP servers only grant their product scopes and list no profile tool, so for them the name is what tells accounts apart. Disconnecting clears `account`.

**Dashboard.** On a connected app's card in **Browse**, **Account** adds another one; so does **Add another account** in a connector's sheet and **Add account** on a group in **Connected**. It asks the display name (prefilled "Gmail 2"), then runs the normal connect flow (sign-in window, or key / URL first). The Connected tab keeps an app's accounts together ("Gmail · 2 accounts"); every row, and every connector on the agent page (Tools & Skills → Connectors), shows its name and what tells it apart (the signed-in account, else its id). "Who can use it" is set per account in its sheet.

**API / MCP / Polpo.**

```bash
curl -X POST http://localhost:3000/api/v1/connectors -H 'Content-Type: application/json' \
  -d '{"catalogId": "gmail", "name": "Gmail – info@lumea.dev", "access": {"agents": ["support"]}}'
# → {"data": {"id": "gmail-2", "name": "Gmail – info@lumea.dev", "catalogId": "gmail", "status": "needs_auth", …}}
```

`polpo_connector_add { catalog_id: "gmail", name: "Gmail – info@lumea.dev" }` (and Polpo's `connector_add`) does the same and returns the sign-in link. `polpo_connectors_list` / `connectors_list` show each one's id, name, account and "another gmail account".

**How agents tell them apart.** A connector tool's description starts with the connector's name and account (`[Gmail 2 – info@lumea.dev] Search threads…`), on Polpo's engine, in progressive discovery (`tools_search` groups) and as harness host tools (Claude Code, Codex). The prompt's Connectors section lists each granted connector by name with its `mcp__<id>__*` prefix and, when an agent has several accounts of one app, adds a line such as `2 accounts of the same app: gmail = Gmail; gmail-2 = Gmail – info@lumea.dev`, telling it to use the account the request is about and to ask when that is unclear.

## OAuth

Polpo uses the MCP SDK's OAuth client: protected resource metadata (RFC 9728) and authorization server discovery (RFC 8414), PKCE (S256), the `resource` indicator, and refresh on `401`. How the client is identified:

1. **Client ID Metadata Document** (servers that advertise `client_id_metadata_document_supported`): the client id is this instance's `https://<public URL>/api/v1/connectors/oauth/client-metadata.json`, served without authentication. Needs a public **https** URL.
2. **Dynamic client registration** (RFC 7591) otherwise.
3. **A pre-registered client** for servers that support neither (Google, Slack, GitHub OAuth, HubSpot, Asana, Box, Zoom…): the admin registers an OAuth app with the vendor once and saves it as a **shared OAuth app** (`PUT /api/v1/connectors/oauth-apps/<app>` with `clientId` and `clientSecret`). Every connector of that vendor reuses it (`auth.oauth.app`). A single connector can also carry its own `auth.oauth.clientId` (with `secrets.clientSecret`).

The flow: `POST /connectors/:id/oauth/start` returns the authorization URL (with a random, single-use `state` that expires after 10 minutes); the person signs in at the provider; the browser comes back to `GET /api/v1/connectors/oauth/callback`, which exchanges the code, stores the tokens and connects. The page tells the person they can close the tab (and notifies the dashboard window that opened it). Expired tokens are refreshed automatically; when the refresh fails too the connector shows `needs_reauth` and needs a new authorization. Disconnecting revokes the tokens when the server supports revocation.

### The redirect URI to register

```
<public URL>/api/v1/connectors/oauth/callback
```

`<public URL>` is `POLPO_PUBLIC_URL` when set (it may include a path, e.g. `https://host.ts.net/alessio`), else the origin the dashboard is reached at (forwarded host and protocol behind a proxy). When `POLPO_PUBLIC_URL` is set it is always used for every URL a provider must reach (redirect URI, metadata document URL and its contents), even when the dashboard calls the API through another host or port (e.g. a tailnet-only `:3001`). `GET /api/v1/connectors/catalog` returns it as `redirectUri`. Register exactly this URI on pre-registered OAuth apps.

If the public URL changes, the next Connect drops a stored client that no longer matches (a metadata document URL or a registration for another redirect URI) and registers again. After the provider, the callback page links back to the dashboard: `POLPO_DASHBOARD_URL` (else `POLPO_UI_PUBLIC_URL`, else the public URL). An `error` / `error_description` returned by the provider becomes the connector's `lastError`. The server logs each attempt as `[polpo/connectors] oauth start <id>: …` / `oauth callback <id>: …` (authorization endpoint, client kind, redirect URI; never tokens or state).

### Public URL requirement (Tailscale Funnel, reverse proxies)

The provider redirects the person's browser to the callback, so it must be reachable from that browser; CIMD servers fetch the metadata document from the internet. On instances published through Tailscale Funnel (or another proxy that only exposes some paths), expose these two paths in addition to `/mcp` and the `/oauth` paths:

- `/api/v1/connectors/oauth/callback` (browser redirect; must be reachable by the person's browser)
- `/api/v1/connectors/oauth/client-metadata.json` (fetched by authorization servers that support CIMD; must be reachable from the internet)

With a path prefix (`POLPO_PUBLIC_URL=https://host.ts.net/<name>`), that is `/<name>/api/v1/connectors/oauth/callback` and `/<name>/api/v1/connectors/oauth/client-metadata.json`. Both are safe to expose: the callback only accepts a valid single-use state, and the metadata document is public by design. Everything else under `/api/v1/connectors` stays behind the API key.

Agents on Claude Code / Codex in remote computers also need `/<name>/api/v1/harness-relay` (Polpo's model relay, which keeps their model keys out of the VMs; authenticated by a per-run token): `tailscale funnel --bg --set-path /<name>/api/v1/harness-relay http://127.0.0.1:<port>/api/v1/harness-relay`. See [harnesses.md](harnesses.md#credential-brokering).

## Google (Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, People, Workspace search, Google Cloud)

Google publishes official remote MCP servers (Workspace servers are a Developer Preview). They need a pre-registered client, set up once and shared by every Google connector:

1. In Google Cloud Console → APIs & Services → Credentials, create an **OAuth client** of type **Web application**. For Workspace servers enable **"Use this client for an AI-powered agent"**.
2. Add the redirect URI above (`<public URL>/api/v1/connectors/oauth/callback`) to the client.
3. Enable, in the same project, the product API **and** its MCP API: Gmail (`gmailmcp.googleapis.com`), Drive (`drivemcp.googleapis.com`), Calendar (`calendarmcp.googleapis.com`), Docs (`docsmcp.googleapis.com`), Sheets (`sheetsmcp.googleapis.com`), Slides (`slidesmcp.googleapis.com`), Chat (`chatmcp.googleapis.com`), People, Workspace search (`workspacemcp.googleapis.com`); for Google Cloud servers (BigQuery, Cloud Run, Storage…) their MCP APIs.
4. The project must be enrolled in the Workspace MCP Developer Preview.
5. Save the client as the **`google`** OAuth app (Connectors → OAuth apps, or `PUT /api/v1/connectors/oauth-apps/google` with `clientId` and `clientSecret`).
6. Connect each service with one click (catalog ids `gmail`, `google-calendar`, `google-drive`, `google-docs`, `google-sheets`, `google-slides`, `google-chat`, `google-people`, `google-workspace-search`, `bigquery`, `gcp-*`).

Polpo asks Google for offline access (`access_type=offline`, `prompt=consent`) so a refresh token is issued, with each service's scopes (e.g. Gmail: `gmail.readonly gmail.compose gmail.modify`; Calendar: `calendar.calendarlist.readonly calendar.events.freebusy calendar.events.readonly calendar.events`). The authorization server is `https://accounts.google.com` (Google's MCP servers publish no resource metadata). Google Maps uses an API key instead (`X-Goog-Api-Key`).

## Slack

Slack's MCP server (`https://mcp.slack.com/mcp`) has no dynamic registration: it needs a Slack app of your own, internal to your workspace or published in the Slack Marketplace, set up once:

1. At [api.slack.com/apps](https://api.slack.com/apps) choose **Create New App → From a manifest**, pick the workspace and paste the manifest the dashboard's setup dialog shows (Copy button), with this instance's redirect URL filled in. It has the user token scopes the MCP server's tools use:

   ```json
   {
     "display_information": { "name": "Polpo" },
     "oauth_config": {
       "redirect_urls": ["<public URL>/api/v1/connectors/oauth/callback"],
       "scopes": {
         "user": [
           "search:read.public", "search:read.private", "search:read.mpim", "search:read.im", "search:read.files", "search:read.users",
           "emoji:read", "chat:write",
           "channels:history", "groups:history", "mpim:history", "im:history",
           "channels:write", "groups:write", "im:write", "mpim:write",
           "channels:read", "groups:read", "mpim:read",
           "files:read", "files:write", "users:read", "users:read.email",
           "reactions:write", "reactions:read", "canvases:read", "canvases:write", "lists:read", "lists:write"
         ]
       }
     }
   }
   ```

   Without a manifest: **OAuth & Permissions** → add the redirect URL and these user token scopes.
2. In the app's settings open **Features → Agents** and turn on **"Slack Model Context Protocol (MCP) Server"**. Without it the OAuth sign-in succeeds but the first connection fails with `App is not enabled for Slack MCP server access. Please enable it here: https://api.slack.com/apps/<APP_ID>/app-assistant` (the dashboard shows that link as **Fix it**).
3. Install the app to the workspace (a workspace admin may have to approve it).
4. From **Basic Information → App Credentials** save the Client ID and Client Secret as the **`slack`** OAuth app (Connectors → OAuth apps, or `PUT /api/v1/connectors/oauth-apps/slack`), then connect.

The catalog entry carries these steps (`setup`) and the manifest (`setupManifest`, the redirect URL as `<public URL>/api/v1/connectors/oauth/callback`); Polpo's `connector_add` / `connector_connect` return them while the `slack` OAuth app is missing.

Any connector whose first connection fails with an error that tells the person to enable or approve something at a link gets that link as **Fix it** next to the error, in the connect dialog and in the connector's sheet.

## Custom connectors

Any remote MCP server: `url` (https), `transport` `http` (default; falls back to SSE) or `sse`, and `auth` `none` / `bearer` / `headers` / `oauth` (dynamic registration, CIMD, or `auth.oauth.clientId` + `secrets.clientSecret`, with optional `scopes`, `extraAuthParams`, `authorizationServer` and `resourceIndicator: false` for authorization servers that reject the RFC 8707 `resource` parameter). Non-secret headers go in `transport.headers`.

### Detecting how to connect

Like Claude's custom connector dialog, Polpo works out how to connect from the URL alone (`POST /api/v1/connectors/discover { url }`; the dashboard does it as soon as a URL is typed, `polpo_connector_add` / Polpo's `connector_add` when no `auth` is given, and `detect_only: true` only reports it). Server side, read only, with the icon rules below (https, no private addresses, short timeouts):

1. **Transport**: `POST` an MCP `initialize` (Streamable HTTP); if the endpoint does not take it, `GET` with `Accept: text/event-stream` (legacy SSE).
2. **Sign-in**: `initialize` succeeds → none (and the server's name, title, version, website, icons and instructions are read). `401` / `403` → the `WWW-Authenticate` `resource_metadata`, else the well-known protected resource metadata (RFC 9728: `resource`, `resource_name`, `scopes_supported`, `authorization_servers`), then the authorization server's metadata (RFC 8414, else OpenID Connect discovery): `registration_endpoint` → dynamic client registration, `client_id_metadata_document_supported` → a Client ID Metadata Document, PKCE methods, token endpoint auth methods. A `401` with no OAuth metadata at all → a bearer token.
3. **Recommendation**: `oauth-cimd` (when the server supports it and this instance has a public https URL), else `oauth-dcr`, else `oauth-preregistered` (create a client in the vendor's console: client id and secret), `bearer`, or `none`; with the transport, every scope the resource lists (preselected; untick what you do not want), a name (`serverInfo.title` / `name`, else `resource_name`) and the icon. The other options are listed too, each with one line on what it means.

```bash
curl -X POST $POLPO/api/v1/connectors/discover -H "Authorization: Bearer $KEY" -d '{"url":"https://mcp.sitoinchat.it"}'
# → { "transport": "http", "authRequired": true,
#     "resource": { "resourceName": "SitoInChat", "scopes": ["sites:read","sites:write","sites:publish"], "authorizationServers": ["https://sitoinchat.it/api/auth"] },
#     "authorizationServer": { "registration": true, "cimd": false, "pkceMethods": ["S256"], … },
#     "options": [{ "auth": "oauth-dcr", "recommended": true, … }, { "auth": "oauth-preregistered", … }, { "auth": "bearer", … }],
#     "recommendation": { "transport": "http", "auth": "oauth-dcr", "scopes": [...], "name": "SitoInChat", "icon": { "source": "website", "dataUri": "data:image/svg+xml;base64,…" } } }
```

### Icons

Catalog connectors show their vendor's official icon, bundled with the dashboard (`ui/public/connector-icons`, `scripts/fetch-connector-icons.mjs`): they are never looked up or overridden. A **custom** connector (no `catalogId`) gets its icon the way a good MCP client finds one, first match wins:

1. **The MCP server's own icons**: `initialize` → `serverInfo.icons` (MCP 2025-11-25 `Implementation.icons`: `{ src, mimeType?, sizes?, theme? }`). The best one for light backgrounds (no theme or `light`): SVG, else the largest ≥ 64 px; and, when given, the best `theme: "dark"` one as a variant the dashboard shows on a dark tile in dark mode. `serverInfo.websiteUrl` is remembered for step 3.
2. **The OAuth metadata** (OAuth connectors): a `logo_uri` in the protected resource metadata or the authorization server's metadata.
3. **The website**: `websiteUrl`, the server's registrable domain (`mcp.sitoinchat.it` → `sitoinchat.it`; `co.uk`-style suffixes and hosting platforms such as `*.vercel.app` handled) and the authorization server's origin. The page's `<link rel="icon" | "shortcut icon" | "apple-touch-icon" | "mask-icon">` (with `sizes` and `type`) and its web app manifest's icons, then `/apple-touch-icon.png` and `/favicon.ico` (and the `www.` host when the bare domain does not answer). Best first: SVG, then the largest square ≥ 64 px (PNG preferred); a monochrome mask icon only as a last resort.
4. Nothing usable: the letter tile in the brand color.

**When**: in the background when a custom connector is created, when it connects (its `serverInfo` may carry icons, which then replace a website icon), and lazily when the list is read, so connectors added before this get theirs; a lookup that found nothing is retried after a day, a found icon refreshed on connect after a week. Discovery never blocks or fails a connection. **Refresh icon** in the connector's sheet (or `POST /api/v1/connectors/:id/icon/refresh`) looks it up now.

**Your own icon**: in the sheet, **Upload…** (PNG, SVG, ICO, JPEG, GIF or WebP, 512 KB at most) or **From URL…** (fetched once by the server); `PUT /api/v1/connectors/:id/icon` with `{ dataUri }` or `{ url }`. It is pinned: discovery leaves it alone until **Automatic** (`DELETE /api/v1/connectors/:id/icon`).

**Safety**: icons are fetched by the server only (the dashboard never hotlinks a third-party site), over https, never from a private, loopback, link-local, CGNAT or other reserved address (checked on the address the connection actually uses, so DNS rebinding cannot slip past; `settings.connectors.allowPrivateNetwork` lifts this as for connectors), with at most 3 redirects (each checked again), 5 s per request, 512 KB per image and a total time budget. The image type is read from its bytes, not the Content-Type. SVGs are sanitized: no scripts, event handlers, `foreignObject`, external references (`href`, `src`, CSS `url()` and `@import`: only `#fragments` and inline raster data), DOCTYPE, entities or processing instructions. An ICO holding a PNG (most modern favicons) is stored as that PNG; other ICOs are kept as they are (browsers render them).

**Storage and serving**: the bytes in `<.polpo>/connector-icons/<id>.light` (and `.dark`), the metadata in the connector's `iconAsset` (`source`: `mcp` / `oauth` / `website` / `upload` / `url`, `src`, `mimeType`, `hash`, size, `fetchedAt`, `pinned`, `dark`) and `iconCheckedAt`; removed with the connector. `GET /api/v1/connectors/:id/icon` (authenticated like the other connector routes) sends it with an `ETag` (`If-None-Match` → `304`), `Cache-Control: private, max-age=31536000, immutable` for the hashed URL (`?v=<hash>`, else `no-cache`), `X-Content-Type-Options: nosniff` and a sandboxing `Content-Security-Policy`. The API's connectors carry `iconUrl` (`/connector-icons/<catalogId>.<ext>` for a catalog connector, `/api/v1/connectors/<id>/icon?v=<hash>` for a custom one) and `iconDarkUrl`; MCP's `polpo_connectors_list` gives `icon_url` as an absolute URL. The dashboard fetches API icons with its credentials and shows them everywhere connectors appear (list, sheet, agent → Tools & Skills, a task's tool scope).

### Local (stdio) connectors — admin only

```json
{ "name": "Filesystem", "transport": { "type": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/data"], "env": { "API_TOKEN": "${vault:API_TOKEN}" } },
  "secrets": { "values": { "API_TOKEN": "…" } } }
```

A stdio connector **runs a command on the Polpo server** with the server's user, so only an authenticated API call can create or change one (Polpo's chat tools refuse it). It starts with a minimal environment (PATH, HOME, locale, proxies: no API keys), plus its own `env`, where `${vault:KEY}` is replaced by the connector's secret `KEY` (`secrets.values`). Only add servers you trust as much as the code you run on the host.

## Security

- **Secrets only in the vault**, under the reserved owner `$connectors` (service = connector id; shared OAuth apps under `oauth-app:<id>`): bearer tokens, secret headers, OAuth tokens, client secrets, registered client info, the PKCE verifier and the pending state. `.polpo/connectors.json` holds configuration only. Reserved vault owners are never readable by agents or through the vault API.
- **Write-only secrets**: the API never returns a token, header value or secret, only which ones are set.
- **Network**: remote connectors must use https; private, loopback, link-local and CGNAT (tailnet) addresses are refused unless `settings.connectors.allowPrivateNetwork` is `true` (or `POLPO_CONNECTORS_ALLOW_PRIVATE=1`), which also allows `http://localhost`. The URL is checked when saved and before every connection.
- Tokens are never logged; tool results are capped; tool calls time out and honor cancellation.

## Choosing an agent's tools

Connector access is per connector: an agent granted Linear gets every Linear tool. To give it only some of them, set `connectorTools` on the agent, keyed by connector id:

```json
{ "name": "pm", "connectorTools": { "linear": ["create_issue", "list_issues"], "notion": "*" } }
```

- A missing key or `"*"`: every tool of that connector, current and future (the default).
- A list: only those tools, by the server's own tool name (`create_issue`, not `mcp__linear__create_issue`). An empty list: none.
- It narrows, never grants: an agent gets a tool only when the connector is granted to it (`access.agents`), the tool is not `"off"` (`toolPolicy`), the agent's `connectorTools` selects it, and its `allowedTools` (if any) matches it. Progressive `tools_search` / `tools_load` and harness host tools see only that intersection. Polpo's own chat is not affected.
- Names the connector does not list (renamed, removed, or the connector is disconnected right now) are kept, and shown as stale on the agent page, by `polpo_agent_get` (`stale_connector_tools`) and by `polpo_connectors_list { id, agent }` (`stale_tools`).

Set it from the dashboard (agent page → **Tools & Skills** → Connectors → **Tools** on a granted connector: "All tools" or "Only selected", with search and select all / none), with `PATCH /api/v1/agents/:name { "connectorTools": … }` (the whole map; `null` clears it; `"*"` entries are dropped and lists deduplicated), or over MCP with `connector_tools` on `polpo_agent_create` / `polpo_agent_update`. `polpo_connectors_list { agent }` shows what an agent gets.

## Restricting one task's tools

By default a task inherits every connector and tool its agent has. For a run that must be deterministic (send only from the Gmail 2 account, only create Linear issues, no shell), give the task an optional `toolScope`:

```json
{
  "title": "Send the weekly recap",
  "assignTo": "pm",
  "toolScope": {
    "connectors": ["gmail-2", "linear"],
    "connectorTools": { "linear": ["create_issue"] },
    "allowedTools": ["read", "grep"]
  }
}
```

- `connectors`: the connector ids the run may use (each account of an app is its own connector: `gmail`, `gmail-2`), or `"none"`. Absent: every connector the agent has.
- `connectorTools`: per connector, `"*"` or the server's tool names (as in the agent's `connectorTools`). Absent or `"*"`: what the agent gets of that connector.
- `allowedTools`: built-in tools or patterns (`read`, `bash`, `browser_*`). Absent: the agent's own. Connector tools are chosen with the two fields above, not here (`mcp__…` is refused).
- **Opt-in, narrow only.** No `toolScope` (or `null`): no change at all. A scope never grants: a connector the agent is not granted, a tool its `connectorTools` does not select, a tool turned `"off"`, a tool the connector does not list (checked when it can be listed), or a built-in tool the agent does not have (its `allowedTools`, or the default tools for an agent without them) is refused when the task is created or updated: `400 INVALID_TOOL_SCOPE` with one line per problem. If the agent later loses something the scope names (connector removed, access revoked, tool renamed), the run simply does not get it, and `GET /api/v1/tasks/:id` lists it in `toolScopeStale` (also shown on the task page and by `polpo_task_get`).
- **Enforced everywhere the run's tools are resolved.** The runner applies the scope to the agent config the run gets (`applyTaskToolScope` in `@polpo-ai/core`): Polpo's engine, progressive `tools_search` / `tools_load` (they only see the scoped set), the prompt's Connectors section (a left-out connector is not listed) and harness host tools for Claude Code and Codex all resolve from it. `register_outcome`, `task_result` and `dependency_results` are not affected.
- **Recorded.** Each run records the scope it had (`Task.runs[].toolScope`; `polpo_task_get` / `polpo_task_logs` print "tools restricted (…)").

Where to set it: the task page → **Tools for this task** ("Inherit from agent" or "Restrict": the agent's connectors and accounts, optionally only some of their tools with search and select all / none, optionally only some built-in tools); `POST /api/v1/tasks` and `PATCH /api/v1/tasks/:id` (`toolScope`, `null` clears it); a mission task's `toolScope` (see `missions.md`); MCP `polpo_task_create` / `polpo_task_update` with `connectors`, `connector_tools`, `allowed_tools` (`inherit_tools: true` clears it; any of the three replaces the whole scope) and the same fields on `polpo_mission_create` / `polpo_mission_update` tasks; Polpo's `create_task` / `update_task` / `add_mission_task` / `update_mission_task` (`toolScope`). Scheduled and recurring missions create their tasks from the mission document, so a mission task's scope applies to every run.

## Progressive tool discovery

A few connectors easily add a hundred tools to every request. When a run (a task, a chat turn of an agent or of Polpo) has more tools than `settings.tools.progressiveThreshold` (default 30), it starts with its essential tools plus two meta tools, and the rest is loaded on demand:

- **Deferred:** connector tools (`mcp__*`), and optional groups: for agents browser, email, images/video/audio, Excel/PDF/Word, WhatsApp, phone, Ink Hub, data, company brain, storage; for Polpo step-by-step mission editing, apps, data, company brain, storage, skills and playbooks, Ink Hub, phone, WhatsApp, browser and profiles, computers, agent learning. Everything else (files, shell, HTTP, vault, memory, tasks, missions, team, schedules, connectors management, chat tools…) is always on.
- The prompt lists the deferred groups with their size (`Connector Linear (mcp__linear__*): 12 tools`) and how to search them.
- `tools_search { query?, connectors?, groups?, list?, limit?, offset? }`:
  - **Search** (`query`): ranks the deferred tools by name (snake / camel / kebab split), title, description, parameter names and connector / group. Plurals are folded and the verbs and nouns tool names use count as the same word (send / post, create / add / save, list / search / find / get, delete / remove / trash, update / edit / set, pull request / pr…), in English and Italian ("invia una email", "cerca le issue", "elenca i progetti"); a query that names an app ("… in Linear") puts that app's tools first. Deterministic (no LLM, no embeddings), indexed once per run. It returns the best 8 (`limit`, up to 25) with the `total` of matches and the next `offset` when there are more; weak matches (below 30% of the best score) are left out, and a tie of strong matches at the page edge is shown together.
  - **Filters** (hard, not a boost; connectors and groups together are a union): `connectors` takes a connector id (`gmail-2`), its name or account (`Gmail 2 – info@lumea.dev`, `info@lumea.dev`), `mcp__<id>` for exactly one account, or an app / catalog id (`gmail`: every Gmail account, with a note saying which); `groups` takes group ids (`browser`, `documents`). An unknown value is answered with a note listing the valid ones, never with a silent empty result.
  - **Complete list** (`list: true`, or an empty / `*` query with a filter): every loadable tool in scope, name and first sentence, 50 per page (`limit` up to 100), so nothing is missed. No query and no filter: the connectors and groups with their size.
  - The answer is grouped by connector account and group (`Gmail 2 – info@lumea.dev [connector gmail-2] — 3 matches:`), with the exact names to pass to `tools_load` and `(loaded)` on those already loaded. On Polpo's engine the meta tool's `details` carry the structured result (`ToolSearchResult`: `hits`, `total`, `more`, `nextOffset`, per-connector `counts`, `notes`) for UIs.
- `tools_load { names }` loads tools by exact name, or all the tools of a connector or group: its id (`linear`, `mcp__linear`, `mcp__linear__*`), its name (`Linear`, an account name) or an app (`gmail`: all its accounts) or a group id (`browser`). It reports what it loaded, what was already available and what is unknown, with close names (`did you mean mcp__gmail__send_message?`).
- A loaded tool is declared to the model before its next step as a pi-ai system message with `toolsAdded`. Where the provider supports changing tools mid-conversation it goes inline and the cached prompt prefix survives: Anthropic (inline `tool_addition` blocks on recent Claude models), OpenAI Responses (`additional_tools` / tool search on GPT-5.6+ and Codex), Kimi (K3). Every other model gets the current tool list at the top of the request.
- Loaded tools stay for the rest of the conversation: in a chat, the next turns start with the tools loaded (or used) in earlier turns; in a task, for the run. After a compaction, loaded tools are declared again.
- Search and load only see the tools the run was given: `allowedTools`, connector access, `toolPolicy`, the agent's `connectorTools` and the task's `toolScope` are applied first. In a chat, calling a deferred tool by name without loading it loads it (in a task the call fails as an unknown tool until it is loaded).

| Setting | Default | |
|---|---|---|
| `settings.tools.progressiveThreshold` | `30` | Runs with more tools than this defer their optional tools (`"auto"` mode) |
| `settings.tools.progressive` | `"auto"` | Default mode for Polpo and agents: `"auto"`, `"always"`, `"never"` |
| `agent.progressiveTools` | — | Per-agent mode (wins over `settings.tools.progressive`) |

## Configuration

`.polpo/polpo.json`:

```json
{
  "settings": {
    "connectors": {
      "allowPrivateNetwork": false,
      "toolTimeoutMs": 60000
    }
  }
}
```

| Setting | Default | |
|---|---|---|
| `settings.connectors.allowPrivateNetwork` | `false` | Allow connectors on private / local addresses (and `http://localhost`) |
| `settings.connectors.toolTimeoutMs` | `60000` | Default tool call timeout (a connector's `toolTimeoutMs` wins) |
| `POLPO_PUBLIC_URL` (env) | — | The public URL used for the OAuth redirect URI and the client metadata document |
| `POLPO_CONNECTORS_ALLOW_PRIVATE=1` (env) | — | Same as `allowPrivateNetwork` |

Connectors themselves live in `.polpo/connectors.json` (written by the API; edit it by hand only with the server stopped).

## Catalog

`GET /api/v1/connectors/catalog` lists 153 official remote MCP servers (`src/mcp/catalog-data.ts`, generated by `scripts/generate-connector-catalog.mjs` from a verified list): id, name, category, description, `url` or `urlTemplate`, `variants`, transport, auth (`oauth`, `oauth_preregistered`, `bearer`, `none`), `oauthRegistration` (`dcr`, `cimd`, `dcr+cimd`, `preregistered`), notes, docs and the vendor icon. The dashboard bundles the icons (no hotlinking): after regenerating the catalog run `node scripts/fetch-connector-icons.mjs` and commit `ui/public/connector-icons/` and `ui/src/generated/connector-icons.ts`.

### Catalog health check

`node scripts/check-connector-catalog.mjs` (after the build; `--only id,id`, `--json out.json`, `--concurrency 4`, `--timeout 60`, `--no-register`, `--redirect-uri …`) checks every entry the way a real connection starts, server side, without ever signing in or storing anything (`probeCatalogEntry` / `checkCatalog` in `src/mcp/catalog-check.ts`):

- `none`: `initialize` succeeds without credentials; `bearer`: the server refuses an anonymous `initialize`;
- `oauth`: RFC 9728 + RFC 8414 / OpenID discovery, then Polpo's own sign-in start (the MCP SDK's `auth()` with Polpo's OAuth provider, so the dynamic registration and the authorization URL are exactly a connector's) against `https://example.invalid/api/v1/connectors/oauth/callback`; the test registration is deleted again when the provider supports RFC 7592. The authorization URL is then fetched (no session, two redirects at most) and classified: a sign-in / consent page, or an error (`invalid_client`, redirect URI not allowed, bad scope, `invalid_target`…). CIMD can't be tested without a public metadata document: `unverified`;
- `oauth_preregistered`: the authorization server's metadata is reachable and has an authorization endpoint.

It prints a table (id, auth, what the server advertises, registration ok, authorization page, verdict, error) and exits 1 when an entry fails. `.github/workflows/connector-catalog-check.yml` runs it weekly and opens (or comments on) an issue when entries fail.
