/**
 * Etsy (Open API v3), from its public docs and OpenAPI spec (https://developers.etsy.com/documentation).
 * Base https://openapi.etsy.com/v3/application. Every call carries the app's key as
 * `x-api-key: <keystring>:<shared secret>`; shop calls also need the seller's account, connected with
 * OAuth 2.0 (authorization code + PKCE, public client: no client secret at the token endpoint). The
 * access token lasts an hour, the refresh token 90 days and rotates on every refresh: Polpo keeps the
 * new one in the vault.
 *
 * The shop id is a setting (`shop_id`; get_me shows it). The tools (tools.ts) cover everything the API
 * lets a seller do with a shop; every write needs a person's approval, and listings are created as
 * drafts (update_listing activates them). What the API does not have: buyer messages, refunds and
 * cancellations, coupons and Etsy Ads, buying shipping labels.
 */
import { ETSY_TOOLS } from "./tools.js";
import type { McpServerTemplate } from "../types.js";

/** What the tools need: read and write the shop, its listings (delete included) and its orders. */
const SCOPES = ["shops_r", "shops_w", "listings_r", "listings_w", "listings_d", "transactions_r", "transactions_w"];

export const ETSY_TEMPLATE: McpServerTemplate = {
  id: "etsy",
  name: "Etsy",
  vendor: "Etsy",
  category: "Marketplace",
  icon: "etsy",
  description: "Your Etsy shop through Etsy's official Open API v3: listings with photos, videos, digital files, variations, personalization and translations, inventory and prices, orders and tracking, "
    + "shipping profiles, processing times, return policies, sections, shop texts, product safety (GPSR), payments, reviews and the marketplace search. Every change needs a person's approval.",
  docs: "https://developers.etsy.com/documentation",
  revision: 2,
  changelog: [{ revision: 2, note: "The whole API for a shop: shipping profiles (destinations, upgrades), processing times, return policies, sections, shop texts, holidays, photos, videos and digital files, variation photos, attributes, personalization, translations, economic operators (GPSR), order updates, transactions and payments; every field of listings and tracking; categories searched at every level. Needs new permissions (shops_w, listings_d): connect the account again." }, { revision: 1, note: "First version: account, listings, inventory, receipts, shipping profiles, return policies, sections, reviews, ledger, marketplace search; drafts, listing updates, inventory and tracking need approval." }],
  maturity: { testedWithLiveApi: false, note: "Built from Etsy's OpenAPI spec and tested against recorded-shaped responses. The read tools of revision 1 ran against the live API; no write has yet." },
  setup: "An Etsy app (keystring and shared secret) in the vault (polpo-infra / etsy), this instance's callback URL registered in the app, then Connect account: the seller authorizes and the shop id goes in the settings.",
  secrets: {
    keystring: {
      label: "Keystring (API key)",
      howTo: "On developers.etsy.com open Your apps → Create a new app (or an existing one) and copy the Keystring. In the app's settings add this instance's callback URL (shown next to Connect account) to the allowed callback URLs.",
      url: "https://www.etsy.com/developers/your-apps",
    },
    shared_secret: {
      label: "Shared secret",
      howTo: "Same app page on developers.etsy.com: copy the Shared secret. Etsy wants it with the keystring on every call.",
      url: "https://www.etsy.com/developers/your-apps",
    },
    refresh_token: {
      label: "Etsy account",
      howTo: "Filled by Connect account: the shop owner signs in on Etsy and authorizes the app. Lasts 90 days without use; Polpo renews it on every call.",
      scopes: SCOPES,
      recommendation: "A new Etsy app starts with personal access (your own shop); ask Etsy for commercial access only to connect other sellers' shops.",
    },
  },
  spec: {
    name: "Etsy",
    description: "Etsy's official Open API v3 for a seller's shop: listings and their media, inventory, receipts (orders) and shipments, shipping profiles, processing times, policies, sections, payments, reviews and the public marketplace search. "
      + "Writes need a person's approval; new listings are drafts. Before a physical draft the shop needs a shipping profile (create_shipping_profile), a processing profile (create_processing_profile) and, to activate it, a return policy (create_return_policy). "
      + "Prices in answers are amount / divisor. Not in Etsy's API: buyer messages, refunds, coupons, Etsy Ads, shipping labels.",
    icon: "etsy",
    baseUrl: "https://openapi.etsy.com/v3/application",
    allowedDomains: ["openapi.etsy.com", "api.etsy.com"],
    secrets: {
      keystring: { owner: "polpo-infra", service: "etsy", key: "keystring" },
      shared_secret: { owner: "polpo-infra", service: "etsy", key: "shared_secret" },
      refresh_token: { owner: "polpo-infra", service: "etsy", key: "refresh_token" },
    },
    auth: {
      type: "oauth2_authorization_code",
      authorizeUrl: "https://www.etsy.com/oauth/connect",
      tokenUrl: "https://api.etsy.com/v3/public/oauth/token",
      clientIdSecret: "keystring",
      refreshTokenSecret: "refresh_token",
      clientAuth: "body",
      pkce: true,
      scopes: SCOPES,
    },
    headers: { "x-api-key": "{{secrets.keystring}}:{{secrets.shared_secret}}" },
    settingsSchema: [
      { key: "shop_id", label: "Shop id", type: "string", pattern: "\\d{1,14}", help: "The shop the tools work on: filled by itself from get_me when you connect the account (change it only for another shop).", fromAccount: { tool: "get_me", field: "shop_id" } },
    ],
    // photos and videos take longer than a read; the category tree is about 1 MB
    limits: { timeoutMs: 90_000, maxResponseBytes: 6 * 1024 * 1024, maxResultChars: 30_000, retries: 2 },
    tools: ETSY_TOOLS,
  },
  tests: [
    { id: "me", name: "Connected account", tool: "get_me", input: {} },
    { id: "listings", name: "Active listings", tool: "list_listings", input: { limit: 5 } },
  ],
};
