/**
 * Etsy (Open API v3), from its public docs and OpenAPI spec (https://developers.etsy.com/documentation).
 * Base https://openapi.etsy.com/v3/application. Every call carries the app's key as
 * `x-api-key: <keystring>:<shared secret>`; shop calls also need the seller's account, connected with
 * OAuth 2.0 (authorization code + PKCE, public client: no client secret at the token endpoint). The
 * access token lasts an hour, the refresh token 90 days and rotates on every refresh: Polpo keeps the
 * new one in the vault.
 *
 * The shop id is a setting (`shop_id`; get_me shows it). Read-only first: listings, inventory,
 * receipts (orders), shipping and return policies, sections, reviews, payment ledger, the public
 * marketplace search. Writes (draft listing, listing changes, inventory, tracking) need a person's
 * approval; listings are created as drafts, never published here.
 */
import type { McpServerTemplate } from "../types.js";

const READ = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const errors = [
  { status: 401 as const, message: "Etsy refused the credentials: check the keystring and shared secret, or connect the Etsy account again (the refresh token lasts 90 days)" },
  { status: 403 as const, message: "Etsy refused this call: the connected account lacks the scope it needs, or it is not the shop's owner" },
  { status: 404 as const, message: "Etsy has no such item (is shop_id in the server's settings right? get_me shows it)" },
  { status: 429 as const, message: "Etsy's rate limit was hit: wait a little and try again" },
];
const paging = { count: { path: "count", op: "value" as const } };
const offsetLimit = {
  limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 25" },
  offset: { type: "integer", minimum: 0 },
};
const money = (p: string) => [`${p}.amount`, `${p}.divisor`, `${p}.currency_code`];
const listingFields = ["listing_id", "title", "state", "quantity", "url", ...money("price"), "tags", "taxonomy_id", "shipping_profile_id", "views", "num_favorers", "updated_timestamp"];
const receiptFields = [
  "receipt_id", "status", "name", "country_iso", "is_paid", "is_shipped", "create_timestamp", "updated_timestamp",
  ...money("grandtotal"), ...money("subtotal"), ...money("total_shipping_cost"), "message_from_buyer",
];

export const ETSY_TEMPLATE: McpServerTemplate = {
  id: "etsy",
  name: "Etsy",
  vendor: "Etsy",
  category: "Marketplace",
  icon: "etsy",
  description: "Your Etsy shop through Etsy's official Open API v3: listings, inventory and prices, orders (receipts) and shipping, policies, sections, reviews, payment ledger and the marketplace search. "
    + "Draft listings, listing changes, inventory and tracking need a person's approval.",
  docs: "https://developers.etsy.com/documentation",
  revision: 1,
  changelog: [{ revision: 1, note: "First version: account, listings, inventory, receipts, shipping profiles, return policies, sections, reviews, ledger, marketplace search; drafts, listing updates, inventory and tracking need approval." }],
  maturity: { testedWithLiveApi: false, note: "Built from Etsy's OpenAPI spec and tested against recorded-shaped responses; nobody has run it against the live API yet." },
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
      scopes: ["shops_r", "listings_r", "listings_w", "transactions_r", "transactions_w"],
      recommendation: "A new Etsy app starts with personal access (your own shop); ask Etsy for commercial access only to connect other sellers' shops.",
    },
  },
  spec: {
    name: "Etsy",
    description: "Etsy's official Open API v3 for a seller's shop: listings, inventory, receipts (orders) and shipments, policies, reviews, payment ledger and the public marketplace search. "
      + "Writes need a person's approval; new listings are drafts.",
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
      scopes: ["shops_r", "listings_r", "listings_w", "transactions_r", "transactions_w"],
    },
    headers: { "x-api-key": "{{secrets.keystring}}:{{secrets.shared_secret}}" },
    settingsSchema: [
      { key: "shop_id", label: "Shop id", type: "string", pattern: "\\d{1,14}", help: "The shop the tools work on: filled by itself from get_me when you connect the account (change it only for another shop).", fromAccount: { tool: "get_me", field: "shop_id" } },
    ],
    limits: { timeoutMs: 30_000, maxResultChars: 30_000, retries: 2 },
    tools: [
      {
        name: "get_me",
        title: "Connected account",
        description: "The connected Etsy account: user id and shop id. Put the shop id in the server's settings (shop_id).",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: { method: "GET", url: "/users/me", response: { fields: ["user_id", "shop_id"] }, errors },
      },
      {
        name: "get_shop",
        title: "Shop",
        description: "Your shop (shop_id setting): name, title, currency, active listings, sales, reviews, vacation mode, URL.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}",
          response: { fields: ["shop_id", "shop_name", "title", "currency_code", "listing_active_count", "transaction_sold_count", "review_count", "review_average", "is_vacation", "url"] },
          errors,
        },
      },
      {
        name: "list_listings",
        title: "Shop listings",
        description: "Your shop's listings by state (active, inactive, draft, expired, sold_out; default active): id, title, quantity, price (amount / divisor), views, favorites. Paged with limit / offset; `count` is the total.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            state: { type: "string", enum: ["active", "inactive", "sold_out", "draft", "expired"] },
            sort_on: { type: "string", enum: ["created", "price", "updated", "score"] }, sort_order: { type: "string", enum: ["asc", "desc"] },
            ...offsetLimit,
          },
        },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}/listings",
          query: { state: "{{input.state ?? \"active\"}}", sort_on: "{{input.sort_on}}", sort_order: "{{input.sort_order}}", limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: { pick: "results", fields: listingFields, aggregates: paging },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "count" }, errors,
        },
      },
      {
        name: "get_listing",
        title: "Listing",
        description: "One listing: title, description, state, price, quantity, tags, materials, who / when made, shipping profile, images (includes: Images).",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: { listing_id: { type: "integer" }, includes: { type: "string", description: "Extra parts, comma-separated: Images, Shop, Videos, Translations, Personalization" } },
          required: ["listing_id"],
        },
        annotations: READ,
        http: {
          method: "GET", url: "/listings/{{input.listing_id}}", query: { includes: "{{input.includes}}" },
          response: {
            fields: [...listingFields, "description", "materials", "who_made", "when_made", "is_supply", "shop_section_id", "return_policy_id", "images[*].url_570xN"],
          },
          errors,
        },
      },
      {
        name: "get_listing_inventory",
        title: "Listing inventory",
        description: "A listing's inventory: products (variations) with SKU, property values, offerings (price, quantity, enabled). Read it before update_listing_inventory: that call replaces it all.",
        kind: "http",
        inputSchema: { type: "object", properties: { listing_id: { type: "integer" } }, required: ["listing_id"] },
        annotations: READ,
        http: { method: "GET", url: "/listings/{{input.listing_id}}/inventory", response: { fields: ["products", "price_on_property", "quantity_on_property", "sku_on_property"] }, errors },
      },
      {
        name: "search_marketplace",
        title: "Search Etsy",
        description: "Active listings across Etsy (public search, any shop): keywords, price range in the shop's currency, sort. Useful to check prices and competitors.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            keywords: { type: "string" }, min_price: { type: "number" }, max_price: { type: "number" },
            sort_on: { type: "string", enum: ["created", "price", "updated", "score"] }, sort_order: { type: "string", enum: ["asc", "desc"] },
            shop_location: { type: "string", description: "e.g. Italy" }, ...offsetLimit,
          },
          required: ["keywords"],
        },
        annotations: READ,
        http: {
          method: "GET", url: "/listings/active",
          query: {
            keywords: "{{input.keywords}}", min_price: "{{input.min_price}}", max_price: "{{input.max_price}}", sort_on: "{{input.sort_on}}", sort_order: "{{input.sort_order}}",
            shop_location: "{{input.shop_location}}", limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}",
          },
          response: { pick: "results", fields: ["listing_id", "shop_id", "title", ...money("price"), "url", "num_favorers"], aggregates: paging },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "count" }, errors,
        },
      },
      {
        name: "list_receipts",
        title: "Orders",
        description: "Your shop's receipts (orders), newest first: id, buyer name, country, paid / shipped, totals (amount / divisor). Filter by paid, shipped, canceled and creation time (epoch seconds). Paged with limit / offset.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            was_paid: { type: "boolean" }, was_shipped: { type: "boolean" }, was_canceled: { type: "boolean" },
            min_created: { type: "integer", description: "Epoch seconds" }, max_created: { type: "integer", description: "Epoch seconds" }, ...offsetLimit,
          },
        },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}/receipts",
          query: {
            was_paid: "{{input.was_paid}}", was_shipped: "{{input.was_shipped}}", was_canceled: "{{input.was_canceled}}",
            min_created: "{{input.min_created}}", max_created: "{{input.max_created}}", sort_on: "created", sort_order: "desc", limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}",
          },
          response: { pick: "results", fields: receiptFields, aggregates: paging },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "count" }, errors,
        },
      },
      {
        name: "get_receipt",
        title: "Order",
        description: "One receipt: buyer, address, totals, the items bought (transactions: listing, title, quantity, price, variations) and its shipments with tracking.",
        kind: "http",
        inputSchema: { type: "object", properties: { receipt_id: { type: "integer" } }, required: ["receipt_id"] },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}/receipts/{{input.receipt_id}}",
          response: {
            fields: [
              ...receiptFields, "formatted_address", "gift_message", "is_gift",
              "transactions[*].transaction_id", "transactions[*].listing_id", "transactions[*].title", "transactions[*].quantity", "transactions[*].price", "transactions[*].variations",
              "shipments",
            ],
          },
          errors,
        },
      },
      {
        name: "list_shipping_profiles",
        title: "Shipping profiles",
        description: "Your shop's shipping profiles: id, title, origin country, processing days. A draft listing needs one.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}/shipping-profiles",
          response: { pick: "results", fields: ["shipping_profile_id", "title", "origin_country_iso", "min_processing_days", "max_processing_days", "profile_type"] }, errors,
        },
      },
      {
        name: "list_return_policies",
        title: "Return policies",
        description: "Your shop's return policies: id, accepts returns / exchanges, return deadline in days.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: { method: "GET", url: "/shops/{{settings.shop_id}}/policies/return", response: { pick: "results", fields: ["return_policy_id", "accepts_returns", "accepts_exchanges", "return_deadline"] }, errors },
      },
      {
        name: "list_sections",
        title: "Shop sections",
        description: "Your shop's sections: id, title, active listings.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: { method: "GET", url: "/shops/{{settings.shop_id}}/sections", response: { pick: "results", fields: ["shop_section_id", "title", "active_listing_count"] }, errors },
      },
      {
        name: "list_reviews",
        title: "Reviews",
        description: "Your shop's reviews, newest first: rating, text, listing, date (epoch seconds). Paged with limit / offset.",
        kind: "http",
        inputSchema: { type: "object", properties: { ...offsetLimit } },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}/reviews", query: { limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: { pick: "results", fields: ["rating", "review", "listing_id", "transaction_id", "language", "create_timestamp"], aggregates: paging },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "count" }, errors,
        },
      },
      {
        name: "list_ledger_entries",
        title: "Payment ledger",
        description: "Your shop's payment account ledger between two dates (epoch seconds, both required): amount, balance, description, type. Sales, fees, refunds, deposits.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: { min_created: { type: "integer", description: "Epoch seconds" }, max_created: { type: "integer", description: "Epoch seconds" }, ...offsetLimit },
          required: ["min_created", "max_created"],
        },
        annotations: READ,
        http: {
          method: "GET", url: "/shops/{{settings.shop_id}}/payment-account/ledger-entries",
          query: { min_created: "{{input.min_created}}", max_created: "{{input.max_created}}", limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: { pick: "results", fields: ["entry_id", "amount", "balance", "currency", "description", "ledger_type", "create_date"], aggregates: paging },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "count" }, errors,
        },
      },
      {
        name: "list_taxonomy",
        title: "Categories",
        description: "Etsy's seller categories (taxonomy): id, name, children. A draft listing needs a taxonomy_id. Filter by a word in the name.",
        kind: "http",
        inputSchema: { type: "object", properties: { search: { type: "string" }, ...offsetLimit } },
        annotations: READ,
        http: {
          method: "GET", url: "/seller-taxonomy/nodes",
          response: { pick: "results", filters: [{ path: "name", input: "search", match: "contains" }], page: { defaultLimit: 25, maxLimit: 100 }, fields: ["id", "name", "level", "parent_id", "full_path_taxonomy_ids"] },
          errors,
        },
      },
      {
        name: "create_draft_listing",
        title: "Create a draft listing",
        description: "Create a listing as a draft in your shop (never published here: the seller activates it on Etsy, or with update_listing state active after approval). "
          + "Price in the shop's currency (e.g. 24.5). Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" }, description: { type: "string" }, price: { type: "number" }, quantity: { type: "integer", minimum: 1 },
            who_made: { type: "string", enum: ["i_did", "someone_else", "collective"] },
            when_made: { type: "string", description: "made_to_order, 2020_2026, 2010_2019, 2007_2009, before_2007, 2000_2006, 1990s … 1700s, before_1700" },
            taxonomy_id: { type: "integer", description: "list_taxonomy" }, shipping_profile_id: { type: "integer", description: "list_shipping_profiles (physical items)" },
            return_policy_id: { type: "integer" }, tags: { type: "array", items: { type: "string" }, maxItems: 13 }, materials: { type: "array", items: { type: "string" } },
            shop_section_id: { type: "integer" }, is_supply: { type: "boolean" }, type: { type: "string", enum: ["physical", "download", "both"] },
          },
          required: ["title", "description", "price", "quantity", "who_made", "when_made", "taxonomy_id"],
        },
        annotations: WRITE,
        requiresApproval: true,
        http: {
          method: "POST", url: "/shops/{{settings.shop_id}}/listings", bodyType: "form",
          body: {
            title: "{{input.title}}", description: "{{input.description}}", price: "{{input.price}}", quantity: "{{input.quantity}}",
            who_made: "{{input.who_made}}", when_made: "{{input.when_made}}", taxonomy_id: "{{input.taxonomy_id}}", shipping_profile_id: "{{input.shipping_profile_id}}",
            return_policy_id: "{{input.return_policy_id}}", tags: "{{input.tags}}", materials: "{{input.materials}}", shop_section_id: "{{input.shop_section_id}}",
            is_supply: "{{input.is_supply ?? false}}", type: "{{input.type ?? \"physical\"}}",
          },
          response: { fields: ["listing_id", "state", "title", "url"] }, errors, retries: 0,
        },
      },
      {
        name: "update_listing",
        title: "Change a listing",
        description: "Change a listing's title, description, tags, materials, section, shipping profile or state (active / inactive). Price and quantity are in the inventory (update_listing_inventory). "
          + "Activating a listing publishes it on Etsy and Etsy charges its listing fee. Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            listing_id: { type: "integer" }, title: { type: "string" }, description: { type: "string" },
            tags: { type: "array", items: { type: "string" }, maxItems: 13 }, materials: { type: "array", items: { type: "string" } },
            shop_section_id: { type: "integer" }, shipping_profile_id: { type: "integer" }, return_policy_id: { type: "integer" },
            state: { type: "string", enum: ["active", "inactive"] },
          },
          required: ["listing_id"],
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
        requiresApproval: true,
        http: {
          method: "PATCH", url: "/shops/{{settings.shop_id}}/listings/{{input.listing_id}}", bodyType: "form",
          body: {
            title: "{{input.title}}", description: "{{input.description}}", tags: "{{input.tags}}", materials: "{{input.materials}}",
            shop_section_id: "{{input.shop_section_id}}", shipping_profile_id: "{{input.shipping_profile_id}}", return_policy_id: "{{input.return_policy_id}}", state: "{{input.state}}",
          },
          response: { fields: ["listing_id", "state", "title", "url"] }, errors, retries: 0,
        },
      },
      {
        name: "update_listing_inventory",
        title: "Change prices and quantities",
        description: "Replace a listing's whole inventory: products with SKU, property values and offerings (price as a number, quantity, is_enabled). Read get_listing_inventory first and send it back changed: "
          + "products left out are removed. Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            listing_id: { type: "integer" },
            products: { type: "array", description: "Each { sku?, property_values: [...], offerings: [{ price, quantity, is_enabled }] }", items: { type: "object" } },
            price_on_property: { type: "array", items: { type: "integer" } }, quantity_on_property: { type: "array", items: { type: "integer" } }, sku_on_property: { type: "array", items: { type: "integer" } },
          },
          required: ["listing_id", "products"],
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
        requiresApproval: true,
        http: {
          method: "PUT", url: "/listings/{{input.listing_id}}/inventory",
          body: {
            products: "{{input.products}}", price_on_property: "{{input.price_on_property}}", quantity_on_property: "{{input.quantity_on_property}}", sku_on_property: "{{input.sku_on_property}}",
          },
          response: { fields: ["products"] }, errors, retries: 0,
        },
      },
      {
        name: "add_tracking",
        title: "Mark as shipped (tracking)",
        description: "Add a tracking code to a receipt: Etsy marks it shipped and emails the buyer. Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            receipt_id: { type: "integer" }, tracking_code: { type: "string" }, carrier_name: { type: "string", description: "e.g. poste-italiane, brt, gls, dhl, ups" },
            note_to_buyer: { type: "string" }, send_bcc: { type: "boolean", description: "A copy of the buyer's email to the seller" },
          },
          required: ["receipt_id", "tracking_code", "carrier_name"],
        },
        annotations: WRITE,
        requiresApproval: true,
        http: {
          method: "POST", url: "/shops/{{settings.shop_id}}/receipts/{{input.receipt_id}}/tracking",
          body: { tracking_code: "{{input.tracking_code}}", carrier_name: "{{input.carrier_name}}", note_to_buyer: "{{input.note_to_buyer}}", send_bcc: "{{input.send_bcc ?? false}}" },
          response: { fields: ["receipt_id", "is_shipped", "shipments"] }, errors, retries: 0,
        },
      },
    ],
  },
  tests: [
    { id: "me", name: "Connected account", tool: "get_me", input: {} },
    { id: "listings", name: "Active listings", tool: "list_listings", input: { limit: 5 } },
  ],
};
