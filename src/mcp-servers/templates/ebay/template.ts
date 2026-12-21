/**
 * eBay (the official REST APIs: Browse, Sell Inventory, Fulfillment, Account, Finances, Commerce
 * Identity), from eBay's OpenAPI specs (https://developer.ebay.com/develop/apis). Two kinds of token:
 * the public Browse search runs with an application token (client credentials, scope api_scope),
 * everything else with the seller's account, connected with OAuth 2.0 (authorization code; the
 * redirect_uri is the app's RuName, whose "auth accepted URL" is this instance's callback). The user
 * token lasts 2 hours, the refresh token 18 months and does not rotate; the refresh repeats the scopes.
 *
 * Settings: marketplace (EBAY_IT by default), the listing language and the RuName. Writes (inventory
 * items, offers, publishing, price / quantity, shipping) need a person's approval; publishing an offer
 * puts a live listing on eBay.
 */
import type { McpServerTemplate } from "../types.js";

const READ = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const errors = [
  { status: 401 as const, message: "eBay refused the credentials: check the client id and secret, or connect the eBay account again" },
  { status: 403 as const, message: "eBay refused this call: the connected account lacks the scope it needs (connect it again after changing the scopes)" },
  { status: 404 as const, message: "eBay has no such item" },
  { status: 429 as const, message: "eBay's call limit was hit: wait and try again (daily limits per API)" },
  { status: "4xx" as const, match: "25002", message: "eBay refused the listing: a required field or policy is missing (see the error details)" },
];
const SELL = "https://api.ebay.com/sell";
const offsetLimit = (max: number, def: number) => ({
  limit: { type: "integer", minimum: 1, maximum: max, description: `Default ${def}` },
  offset: { type: "integer", minimum: 0 },
});
const paging = { total: { path: "total", op: "value" as const }, next: { path: "next", op: "value" as const } };
const price = (p: string) => [`${p}.value`, `${p}.currency`];
const marketplace = "{{settings.marketplace_id}}";
const language = { "Content-Language": "{{settings.content_language}}", "Accept-Language": "{{settings.content_language}}" };

export const EBAY_TEMPLATE: McpServerTemplate = {
  id: "ebay",
  name: "eBay",
  vendor: "eBay",
  category: "Marketplace",
  icon: "ebay",
  description: "eBay through its official REST APIs: marketplace search and items, your inventory, offers and listings, orders and shipping, business policies, payouts and transactions. "
    + "Creating or publishing listings, prices and quantities, and shipping need a person's approval.",
  docs: "https://developer.ebay.com/develop/apis",
  revision: 1,
  changelog: [{ revision: 1, note: "First version: Browse search (app token), account, inventory items, offers, locations, orders, policies, finances; inventory, offers, publish / withdraw, price and quantity, shipping need approval." }],
  maturity: { testedWithLiveApi: false, note: "Built from eBay's OpenAPI specs and tested against recorded-shaped responses; nobody has run it against the live API yet." },
  setup: "An eBay production keyset (client id and secret) in the vault (polpo-infra / ebay), a RuName whose auth accepted URL is this instance's callback URL (in the settings), then Connect account.",
  secrets: {
    client_id: {
      label: "App ID (Client ID)",
      howTo: "On developer.ebay.com open Application Keys and copy the Production App ID (Client ID). Create a keyset first if there is none.",
      url: "https://developer.ebay.com/my/keys",
    },
    client_secret: {
      label: "Cert ID (Client Secret)",
      howTo: "Same page, Production keyset: copy the Cert ID (Client Secret).",
      url: "https://developer.ebay.com/my/keys",
    },
    refresh_token: {
      label: "eBay account",
      howTo: "Filled by Connect account: the seller signs in on eBay and agrees. First, on Application Keys → User Tokens → Get a Token from eBay via Your Application, add a RuName: "
        + "set its Auth accepted URL to this instance's callback URL (shown next to Connect account) and put the RuName in the server's settings.",
      url: "https://developer.ebay.com/my/auth/?env=production&index=0",
      scopes: ["sell.inventory", "sell.fulfillment", "sell.account.readonly", "sell.finances", "commerce.identity.readonly"],
      recommendation: "The refresh token lasts 18 months: connect again when eBay says it expired.",
    },
  },
  spec: {
    name: "eBay",
    description: "eBay's official REST APIs: Browse (marketplace search), Sell Inventory (items, offers, listings), Fulfillment (orders, shipping), Account (business policies), Finances (payouts, transactions) and Identity. "
      + "Writes need a person's approval; publishing an offer makes a live listing.",
    icon: "ebay",
    baseUrl: "https://api.ebay.com",
    allowedDomains: ["api.ebay.com", "apiz.ebay.com"],
    secrets: {
      client_id: { owner: "polpo-infra", service: "ebay", key: "client_id" },
      client_secret: { owner: "polpo-infra", service: "ebay", key: "client_secret" },
      refresh_token: { owner: "polpo-infra", service: "ebay", key: "refresh_token" },
    },
    auth: {
      type: "oauth2_authorization_code",
      authorizeUrl: "https://auth.ebay.com/oauth2/authorize",
      tokenUrl: "https://api.ebay.com/identity/v1/oauth2/token",
      clientIdSecret: "client_id",
      clientSecretSecret: "client_secret",
      refreshTokenSecret: "refresh_token",
      clientAuth: "basic",
      scopesOnRefresh: true,
      redirectUri: "{{settings.ru_name}}",
      scopes: [
        "https://api.ebay.com/oauth/api_scope",
        "https://api.ebay.com/oauth/api_scope/sell.inventory",
        "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
        "https://api.ebay.com/oauth/api_scope/sell.account.readonly",
        "https://api.ebay.com/oauth/api_scope/sell.finances",
        "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
      ],
      appToken: { scopes: ["https://api.ebay.com/oauth/api_scope"], tools: ["search_items", "get_item"] },
    },
    headers: { "X-EBAY-C-MARKETPLACE-ID": marketplace },
    settingsSchema: [
      {
        key: "marketplace_id", label: "Marketplace", type: "enum", default: "EBAY_IT",
        options: ["EBAY_IT", "EBAY_DE", "EBAY_FR", "EBAY_ES", "EBAY_GB", "EBAY_US", "EBAY_AT", "EBAY_BE", "EBAY_NL", "EBAY_IE", "EBAY_CH", "EBAY_PL", "EBAY_CA", "EBAY_AU"],
        help: "The eBay site searches, listings and policies use.",
      },
      { key: "content_language", label: "Listing language", type: "string", default: "it-IT", pattern: "[a-z]{2}-[A-Z]{2}", help: "Language of inventory items and offers (e.g. it-IT, en-GB)." },
      { key: "ru_name", label: "RuName", type: "string", pattern: "[A-Za-z0-9_.\\-]{3,120}", help: "The RuName (eBay Redirect URL name) of the app; its auth accepted URL must be this instance's callback URL. Needed to connect the account." },
    ],
    limits: { timeoutMs: 30_000, maxResultChars: 30_000, retries: 2 },
    tools: [
      {
        name: "search_items",
        title: "Search eBay",
        description: "Items for sale on the marketplace (public search, no account needed): title, price, condition, seller, item id, URL. Filter like eBay's Browse API "
          + "(e.g. price:[10..50],priceCurrency:EUR, conditions:{NEW}, buyingOptions:{FIXED_PRICE}); sort by price, -price, newlyListed, endingSoonest.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            q: { type: "string" }, category_ids: { type: "string" }, gtin: { type: "string" }, filter: { type: "string" },
            sort: { type: "string", enum: ["price", "-price", "distance", "newlyListed", "endingSoonest"] }, ...offsetLimit(200, 20),
          },
        },
        annotations: READ,
        http: {
          method: "GET", url: "/buy/browse/v1/item_summary/search",
          query: { q: "{{input.q}}", category_ids: "{{input.category_ids}}", gtin: "{{input.gtin}}", filter: "{{input.filter}}", sort: "{{input.sort}}", limit: "{{input.limit ?? 20}}", offset: "{{input.offset}}" },
          response: {
            pick: "itemSummaries",
            fields: ["itemId", "title", ...price("price"), "condition", "seller.username", "seller.feedbackPercentage", "itemLocation.country", "buyingOptions", "itemWebUrl"],
            aggregates: paging,
          },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "total" }, errors,
        },
      },
      {
        name: "get_item",
        title: "eBay item",
        description: "One marketplace item by its RESTful id (v1|123…|0, from search_items): title, price, condition, description, aspects, seller, shipping, returns.",
        kind: "http",
        inputSchema: { type: "object", properties: { item_id: { type: "string" } }, required: ["item_id"] },
        annotations: READ,
        http: {
          method: "GET", url: "/buy/browse/v1/item/{{input.item_id}}",
          response: {
            fields: ["itemId", "title", ...price("price"), "condition", "shortDescription", "localizedAspects", "seller.username", "estimatedAvailabilities", "shippingOptions", "returnTerms", "itemWebUrl"],
          },
          errors,
        },
      },
      {
        name: "get_user",
        title: "Connected account",
        description: "The connected eBay account: user id, username, account type, registration marketplace.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: { method: "GET", url: "https://apiz.ebay.com/commerce/identity/v1/user/", response: { fields: ["userId", "username", "accountType", "registrationMarketplaceId", "status"] }, errors },
      },
      {
        name: "list_inventory_items",
        title: "Inventory items",
        description: "Your inventory items (products by SKU): title, condition, available quantity. Paged with limit / offset.",
        kind: "http",
        inputSchema: { type: "object", properties: { ...offsetLimit(200, 25) } },
        annotations: READ,
        http: {
          method: "GET", url: `${SELL}/inventory/v1/inventory_item`, query: { limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: { pick: "inventoryItems", fields: ["sku", "product.title", "condition", "availability.shipToLocationAvailability.quantity", "locale"], aggregates: paging },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "total" }, errors,
        },
      },
      {
        name: "get_inventory_item",
        title: "Inventory item",
        description: "One inventory item by SKU: product (title, description, aspects, images, identifiers), condition, quantity, package.",
        kind: "http",
        inputSchema: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
        annotations: READ,
        http: { method: "GET", url: `${SELL}/inventory/v1/inventory_item/{{input.sku}}`, response: { fields: ["sku", "product", "condition", "conditionDescription", "availability", "packageWeightAndSize"] }, errors },
      },
      {
        name: "list_offers",
        title: "Offers",
        description: "The offers (listings, published or not) of a SKU: offer id, status, price, quantity, category, policies, listing id.",
        kind: "http",
        inputSchema: { type: "object", properties: { sku: { type: "string" }, ...offsetLimit(100, 25) }, required: ["sku"] },
        annotations: READ,
        http: {
          method: "GET", url: `${SELL}/inventory/v1/offer`,
          query: { sku: "{{input.sku}}", marketplace_id: marketplace, limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: {
            pick: "offers",
            fields: ["offerId", "sku", "status", "format", ...price("pricingSummary.price"), "availableQuantity", "categoryId", "listing.listingId", "listing.listingStatus", "listingPolicies"],
            aggregates: paging,
          },
          errors,
        },
      },
      {
        name: "list_locations",
        title: "Inventory locations",
        description: "Your inventory locations (merchantLocationKey, name, address, status). An offer needs one.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: { method: "GET", url: `${SELL}/inventory/v1/location`, response: { pick: "locations", fields: ["merchantLocationKey", "name", "location.address", "merchantLocationStatus", "locationTypes"] }, errors },
      },
      {
        name: "list_policies",
        title: "Business policies",
        description: "Your business policies on the marketplace, by kind (fulfillment, payment, return): id, name, description. An offer needs one of each.",
        kind: "http",
        inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["fulfillment", "payment", "return"] } }, required: ["kind"] },
        annotations: READ,
        http: {
          method: "GET", url: `${SELL}/account/v1/{{input.kind}}_policy`, query: { marketplace_id: marketplace },
          response: { fields: ["total", "fulfillmentPolicies", "paymentPolicies", "returnPolicies"] }, errors,
        },
      },
      {
        name: "list_orders",
        title: "Orders",
        description: "Your orders, newest first: id, created, buyer, status (payment, fulfillment), total, items. Filter like eBay (e.g. creationdate:[2026-12-01T00:00:00.000Z..], "
          + "orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}). Paged with limit / offset.",
        kind: "http",
        inputSchema: { type: "object", properties: { filter: { type: "string" }, order_ids: { type: "string", description: "Comma-separated" }, ...offsetLimit(200, 25) } },
        annotations: READ,
        http: {
          method: "GET", url: `${SELL}/fulfillment/v1/order`,
          query: { filter: "{{input.filter}}", orderIds: "{{input.order_ids}}", limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: {
            pick: "orders",
            fields: [
              "orderId", "creationDate", "buyer.username", "orderPaymentStatus", "orderFulfillmentStatus", ...price("pricingSummary.total"),
              "lineItems[*].lineItemId", "lineItems[*].sku", "lineItems[*].title", "lineItems[*].quantity",
            ],
            aggregates: paging,
          },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "total" }, errors,
        },
      },
      {
        name: "get_order",
        title: "Order",
        description: "One order: buyer, ship-to address, items (line item ids for shipping), totals, payments, fulfillments.",
        kind: "http",
        inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
        annotations: READ,
        http: {
          method: "GET", url: `${SELL}/fulfillment/v1/order/{{input.order_id}}`,
          response: {
            fields: [
              "orderId", "creationDate", "buyer", "orderPaymentStatus", "orderFulfillmentStatus", "pricingSummary", "lineItems",
              "fulfillmentStartInstructions[*].shippingStep.shipTo", "fulfillmentHrefs", "cancelStatus",
            ],
          },
          errors,
        },
      },
      {
        name: "list_transactions",
        title: "Transactions",
        description: "Your monetary transactions (sales, refunds, fees, payouts…): id, type, date, amount, order. Filter like eBay (e.g. transactionDate:[2026-12-01T00:00:00.000Z..2026-12-31T23:59:59.000Z], "
          + "transactionType:{SALE}). Paged with limit / offset.",
        kind: "http",
        inputSchema: { type: "object", properties: { filter: { type: "string" }, sort: { type: "string", enum: ["transactionDate", "-transactionDate"] }, ...offsetLimit(1000, 25) } },
        annotations: READ,
        http: {
          method: "GET", url: "https://apiz.ebay.com/sell/finances/v1/transaction",
          query: { filter: "{{input.filter}}", sort: "{{input.sort ?? \"-transactionDate\"}}", limit: "{{input.limit ?? 25}}", offset: "{{input.offset}}" },
          response: {
            pick: "transactions",
            fields: ["transactionId", "transactionType", "transactionStatus", "transactionDate", ...price("amount"), ...price("totalFeeAmount"), "orderId", "bookingEntry"],
            aggregates: paging,
          },
          pagination: { style: "offset", param: "offset", sizeParam: "limit", totalPath: "total" }, errors,
        },
      },
      {
        name: "get_funds_summary",
        title: "Funds",
        description: "Your seller funds: available, processing, on hold, total.",
        kind: "http",
        inputSchema: { type: "object", properties: {} },
        annotations: READ,
        http: { method: "GET", url: "https://apiz.ebay.com/sell/finances/v1/seller_funds_summary", response: { fields: ["availableFunds", "processingFunds", "fundsOnHold", "totalFunds"] }, errors },
      },
      {
        name: "upsert_inventory_item",
        title: "Create or replace an inventory item",
        description: "Create an inventory item for a SKU, or replace it all (fields left out are cleared): product (title, description, aspects, imageUrls, brand, ean…), condition (e.g. NEW, USED_EXCELLENT), "
          + "quantity. It is not a listing yet: create_offer, then publish_offer. Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            sku: { type: "string" },
            product: { type: "object", description: "{ title, description, aspects: { Brand: [\"…\"] }, imageUrls: [\"https://…\"], ean?: [], mpn?, brand? }" },
            condition: { type: "string" }, condition_description: { type: "string" }, quantity: { type: "integer", minimum: 0 },
            package: { type: "object", description: "packageWeightAndSize: { weight: { value, unit: KILOGRAM }, dimensions: { … } }" },
          },
          required: ["sku", "product", "condition", "quantity"],
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
        requiresApproval: true,
        http: {
          method: "PUT", url: `${SELL}/inventory/v1/inventory_item/{{input.sku}}`, headers: language,
          body: {
            product: "{{input.product}}", condition: "{{input.condition}}", conditionDescription: "{{input.condition_description}}",
            availability: { shipToLocationAvailability: { quantity: "{{input.quantity}}" } }, packageWeightAndSize: "{{input.package}}",
          },
          errors, retries: 0,
        },
      },
      {
        name: "create_offer",
        title: "Create an offer (not published)",
        description: "Create an unpublished offer for a SKU on the marketplace: price, quantity, category, description, the three business policies and the inventory location. "
          + "Nothing goes live until publish_offer. Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            sku: { type: "string" }, price: { type: "number" }, currency: { type: "string", description: "Default EUR" }, quantity: { type: "integer", minimum: 1 },
            category_id: { type: "string" }, listing_description: { type: "string" },
            fulfillment_policy_id: { type: "string" }, payment_policy_id: { type: "string" }, return_policy_id: { type: "string" },
            merchant_location_key: { type: "string", description: "list_locations" }, format: { type: "string", enum: ["FIXED_PRICE", "AUCTION"] },
          },
          required: ["sku", "price", "quantity", "category_id", "fulfillment_policy_id", "payment_policy_id", "return_policy_id", "merchant_location_key"],
        },
        annotations: WRITE,
        requiresApproval: true,
        http: {
          method: "POST", url: `${SELL}/inventory/v1/offer`, headers: language,
          body: {
            sku: "{{input.sku}}", marketplaceId: marketplace, format: "{{input.format ?? \"FIXED_PRICE\"}}", availableQuantity: "{{input.quantity}}",
            categoryId: "{{input.category_id}}", listingDescription: "{{input.listing_description}}", merchantLocationKey: "{{input.merchant_location_key}}",
            pricingSummary: { price: { value: "{{input.price}}", currency: "{{input.currency ?? \"EUR\"}}" } },
            listingPolicies: {
              fulfillmentPolicyId: "{{input.fulfillment_policy_id}}", paymentPolicyId: "{{input.payment_policy_id}}", returnPolicyId: "{{input.return_policy_id}}",
            },
          },
          response: { fields: ["offerId", "warnings"] }, errors, retries: 0,
        },
      },
      {
        name: "publish_offer",
        title: "Publish an offer",
        description: "Publish an offer: it becomes a live eBay listing (insertion fees may apply). Every call needs a person's approval.",
        kind: "http",
        inputSchema: { type: "object", properties: { offer_id: { type: "string" } }, required: ["offer_id"] },
        annotations: { ...WRITE, destructiveHint: true },
        requiresApproval: true,
        http: { method: "POST", url: `${SELL}/inventory/v1/offer/{{input.offer_id}}/publish`, body: {}, response: { fields: ["listingId", "warnings"] }, errors, retries: 0 },
      },
      {
        name: "withdraw_offer",
        title: "End a listing",
        description: "End the live listing of an offer (the offer and inventory item stay, unpublished). Every call needs a person's approval.",
        kind: "http",
        inputSchema: { type: "object", properties: { offer_id: { type: "string" } }, required: ["offer_id"] },
        annotations: { ...WRITE, destructiveHint: true },
        requiresApproval: true,
        http: { method: "POST", url: `${SELL}/inventory/v1/offer/{{input.offer_id}}/withdraw`, body: {}, response: { fields: ["listingId", "warnings"] }, errors, retries: 0 },
      },
      {
        name: "update_price_quantity",
        title: "Change prices and quantities",
        description: "Change price and / or quantity of up to 25 SKUs at once (live listings update). Each request: { sku, shipToLocationAvailability?: { quantity }, offers?: [{ offerId, availableQuantity?, price?: { value, currency } }] }. "
          + "Every call needs a person's approval.",
        kind: "http",
        inputSchema: { type: "object", properties: { requests: { type: "array", maxItems: 25, items: { type: "object" } } }, required: ["requests"] },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
        requiresApproval: true,
        http: { method: "POST", url: `${SELL}/inventory/v1/bulk_update_price_quantity`, body: { requests: "{{input.requests}}" }, response: { fields: ["responses"] }, errors, retries: 0 },
      },
      {
        name: "ship_order",
        title: "Mark as shipped (tracking)",
        description: "Add a shipment with tracking to an order's line items (get_order lists them): eBay marks them shipped and tells the buyer. Every call needs a person's approval.",
        kind: "http",
        inputSchema: {
          type: "object",
          properties: {
            order_id: { type: "string" },
            line_items: { type: "array", items: { type: "object", properties: { lineItemId: { type: "string" }, quantity: { type: "integer" } }, required: ["lineItemId", "quantity"] } },
            carrier: { type: "string", description: "eBay carrier code, e.g. POSTE_ITALIANE, BRT, GLS, DHL, UPS" }, tracking_number: { type: "string" },
            shipped_date: { type: "string", description: "ISO date-time; default now" },
          },
          required: ["order_id", "line_items", "carrier", "tracking_number"],
        },
        annotations: WRITE,
        requiresApproval: true,
        http: {
          method: "POST", url: `${SELL}/fulfillment/v1/order/{{input.order_id}}/shipping_fulfillment`,
          body: { lineItems: "{{input.line_items}}", shippingCarrierCode: "{{input.carrier}}", trackingNumber: "{{input.tracking_number}}", shippedDate: "{{input.shipped_date}}" },
          errors, retries: 0,
        },
      },
    ],
  },
  tests: [
    { id: "search", name: "Marketplace search", tool: "search_items", input: { q: "lego", limit: 3 } },
    { id: "user", name: "Connected account", tool: "get_user", input: {} },
    { id: "orders", name: "Latest orders", tool: "list_orders", input: { limit: 3 } },
  ],
};
