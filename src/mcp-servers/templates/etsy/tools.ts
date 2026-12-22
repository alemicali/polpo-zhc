/**
 * The tools of the Etsy template: one per operation of Etsy's Open API v3 that a seller uses on a shop
 * (src/__tests__/etsy-template.test.ts checks them against the spec's operations, inputs and scopes,
 * and lists the few operations left out with the reason). Descriptions are short on purpose: every
 * agent that may use the connector carries all of them.
 */
import type { HttpFilePart, HttpMethod, HttpResponseMapping, McpServerTool } from "../../types.js";

type Props = Record<string, Record<string, unknown>>;

const ERRORS = [
  { status: 401 as const, message: "Etsy refused the credentials: check the keystring and shared secret, or connect the Etsy account again (the refresh token lasts 90 days)" },
  { status: 403 as const, message: "Etsy refused this call: the connected account lacks the permission it needs (connect it again in the server's Settings to grant the new ones), or it is not the shop's owner" },
  { status: 404 as const, message: "Etsy has no such item (is shop_id in the server's settings right? get_me shows it)" },
  { status: 429 as const, message: "Etsy's rate limit was hit: wait a little and try again" },
];

const SHOP = "/shops/{{settings.shop_id}}";
const LISTING = `${SHOP}/listings/{{input.listing_id}}`;
const PROFILE = `${SHOP}/shipping-profiles/{{input.shipping_profile_id}}`;

const int: Record<string, unknown> = { type: "integer" };
const str: Record<string, unknown> = { type: "string" };
const num: Record<string, unknown> = { type: "number" };
const bool: Record<string, unknown> = { type: "boolean" };
const d = (type: Record<string, unknown>, description: string) => ({ ...type, description });
const oneOf = (...values: string[]) => ({ type: "string", enum: values });
const ints = { type: "array", items: { type: "integer" } };
const strs = { type: "array", items: { type: "string" } };
const epoch = d(int, "Epoch seconds");
const PAGE: Props = { limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 25" }, offset: { type: "integer", minimum: 0 } };
const SORT: Props = { sort_on: oneOf("created", "price", "updated", "score"), sort_order: oneOf("asc", "desc") };
const listingId: Props = { listing_id: int };

interface ToolDef {
  name: string;
  title: string;
  description: string;
  url: string;
  props?: Props;
  required?: string[];
  response?: HttpResponseMapping;
}

const inputOf = (name: string) => `{{input.${name}}}`;
const inUrl = (url: string, name: string) => url.includes(inputOf(name));

/** A read: the inputs that are not in the URL go in the query; `paged` adds limit / offset and the total. */
function read(def: ToolDef & { paged?: boolean; query?: Record<string, string>; local?: string[] }): McpServerTool {
  const props: Props = { ...(def.props ?? {}), ...(def.paged ? PAGE : {}) };
  const query: Record<string, string> = {};
  for (const name of Object.keys(props)) if (!inUrl(def.url, name) && !def.local?.includes(name)) query[name] = name === "limit" ? "{{input.limit ?? 25}}" : inputOf(name);
  Object.assign(query, def.query ?? {});
  return {
    name: def.name, title: def.title, description: def.description, kind: "http",
    inputSchema: { type: "object", properties: props, ...(def.required ? { required: def.required } : {}) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    http: {
      method: "GET", url: def.url, ...(Object.keys(query).length ? { query } : {}),
      response: { ...(def.response ?? {}), ...(def.paged ? { aggregates: { count: { path: "count", op: "value" as const } } } : {}) },
      ...(def.paged ? { pagination: { style: "offset" as const, param: "offset", sizeParam: "limit", totalPath: "count" } } : {}),
      errors: ERRORS,
    },
  };
}

/** A write: a person approves every call; the inputs that are not in the URL (or query) go in the body. */
function write(def: ToolDef & {
  method: HttpMethod; body?: "json" | "form"; files?: Record<string, HttpFilePart>; /** Inputs that only feed the files. */ fileInputs?: string[];
  defaults?: Record<string, string>; query?: Record<string, string>; destructive?: boolean;
}): McpServerTool {
  const props = def.props ?? {};
  const body: Record<string, string> = {};
  if (def.method !== "DELETE") for (const name of Object.keys(props)) if (!inUrl(def.url, name) && !def.fileInputs?.includes(name) && !def.query?.[name]) body[name] = def.defaults?.[name] ?? inputOf(name);
  const destructive = def.destructive ?? def.method === "DELETE";
  const idempotent = def.method === "PUT" || def.method === "PATCH" || def.method === "DELETE";
  return {
    name: def.name, title: def.title, description: def.description, kind: "http",
    inputSchema: { type: "object", properties: props, ...(def.required ? { required: def.required } : {}) },
    annotations: { readOnlyHint: false, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: true },
    requiresApproval: true,
    http: {
      method: def.method, url: def.url, ...(def.query ? { query: def.query } : {}),
      ...(Object.keys(body).length ? { body } : {}),
      ...(def.files ? { bodyType: "multipart" as const, files: def.files } : def.body === "form" || !def.body ? { bodyType: "form" as const } : {}),
      ...(def.response ? { response: def.response } : {}),
      errors: ERRORS, retries: 0,
    },
  };
}

// ── shared inputs ──

const WHEN_MADE = d(str, "made_to_order, 2020_2026, 2010_2019, 2007_2009, before_2007, 2000_2006, 1990s … 1900s, 1800s, 1700s, before_1700");

/** What create_draft_listing and update_listing have in common. */
const LISTING_PROPS: Props = {
  title: d(str, "At most 140 characters"), description: str,
  who_made: oneOf("i_did", "someone_else", "collective"), when_made: WHEN_MADE,
  taxonomy_id: d(int, "list_taxonomy"), type: oneOf("physical", "download", "both"), is_supply: bool,
  shipping_profile_id: d(int, "list_shipping_profiles (physical)"), return_policy_id: d(int, "list_return_policies (needed to activate a physical listing)"),
  shop_section_id: int, tags: { ...strs, maxItems: 13, description: "At most 13, 20 characters each" }, materials: strs,
  image_ids: d(ints, "Up to 20, in order"), production_partner_ids: d(ints, "list_production_partners"),
  should_auto_renew: d(bool, "Renew (and pay the fee) every 4 months"), is_taxable: bool,
  item_weight: num, item_weight_unit: oneOf("oz", "lb", "g", "kg"), item_length: num, item_width: num, item_height: num, item_dimensions_unit: oneOf("in", "ft", "mm", "cm", "m", "yd", "inches"),
  gpsr_manufacturer_type: { ...oneOf("seller", "economic_operator"), description: "EU product safety (GPSR)" }, gpsr_manufacturer_id: d(int, "list_economic_operators"),
  gpsr_responsible_person_type: oneOf("seller", "economic_operator"), gpsr_responsible_person_id: d(int, "list_economic_operators"),
  gpsr_serial_number: str, gpsr_safety_warnings: str,
  ecgt_garan_brand: d(str, "EU commercial guarantee: brand, model, years (3–99) and details go together"), ecgt_garan_model: str, ecgt_garan_years: int, ecgt_garan_guarantee_details: str,
  ecgt_other_commercial_guarantee_details: str, ecgt_after_sales_service_info: str, ecgt_software_update_details: str,
};

const DELIVERY: Props = {
  shipping_carrier_id: d(int, "With mail_class (list_shipping_carriers), or give the delivery days"), mail_class: str,
  min_delivery_days: { type: "integer", minimum: 1, maximum: 45 }, max_delivery_days: { type: "integer", minimum: 1, maximum: 45 },
};
const DESTINATION: Props = {
  destination_country_iso: d(str, "e.g. IT; or destination_region"), destination_region: { ...oneOf("eu", "non_eu", "none"), description: "none = everywhere else" },
};
const COSTS: Props = { primary_cost: d(num, "One item, in the shop's currency"), secondary_cost: d(num, "Each further item") };
const PROCESSING: Props = {
  min_processing_time: { type: "integer", minimum: 1, maximum: 10 }, max_processing_time: { type: "integer", minimum: 1, maximum: 10 }, processing_time_unit: oneOf("business_days", "weeks"),
};
const READINESS: Props = {
  readiness_state: oneOf("ready_to_ship", "made_to_order"),
  min_processing_time: { type: "integer", minimum: 1, maximum: 10 }, max_processing_time: { type: "integer", minimum: 1, maximum: 10 }, processing_time_unit: oneOf("days", "weeks"),
};
const RETURNS: Props = { accepts_returns: bool, accepts_exchanges: bool, return_deadline: { type: "integer", enum: [7, 14, 21, 30, 45, 60, 90], description: "Days; needed when returns or exchanges are accepted" } };
const TRANSLATION: Props = { listing_id: int, language: d(str, "e.g. en, it, de, fr, es"), title: str, description: str, tags: strs };
const OPERATOR: Props = {
  operator_name: str, email: str, phone: str, phone_country_iso: str, first_line: d(str, "Street and number"), second_line: str, city: str, state: str, zip: str, country_iso: d(str, "e.g. IT"), trademark_name: str,
};

const money = (p: string) => [`${p}.amount`, `${p}.divisor`, `${p}.currency_code`];
const LISTING_FIELDS = ["listing_id", "title", "state", "quantity", "url", ...money("price"), "tags", "taxonomy_id", "shipping_profile_id", "views", "num_favorers", "updated_timestamp"];
/** Some lists carry no view count. */
const LISTING_FIELDS_NO_VIEWS = LISTING_FIELDS.filter((f) => f !== "views");
const PUBLIC_LISTING_FIELDS = ["listing_id", "shop_id", "title", ...money("price"), "url", "num_favorers"];
const RECEIPT_FIELDS = [
  "receipt_id", "status", "name", "country_iso", "is_paid", "is_shipped", "create_timestamp", "updated_timestamp",
  ...money("grandtotal"), ...money("subtotal"), ...money("total_shipping_cost"), "message_from_buyer",
];
const TRANSACTION_FIELDS = ["transaction_id", "receipt_id", "listing_id", "title", "quantity", ...money("price"), ...money("shipping_cost"), "variations", "sku", "create_timestamp", "paid_timestamp", "shipped_timestamp", "expected_ship_date"];
const IMAGE_FIELDS = ["listing_image_id", "rank", "alt_text", "url_fullxfull", "full_width", "full_height"];
const VIDEO_FIELDS = ["video_id", "video_state", "video_url", "thumbnail_url", "width", "height"];
const FILE_FIELDS = ["listing_file_id", "filename", "filesize", "filetype", "rank"];
const PROFILE_FIELDS = ["shipping_profile_id", "title", "origin_country_iso", "origin_postal_code", "profile_type", "is_deleted"];
const READINESS_FIELDS = ["readiness_state_id", "readiness_state", "min_processing_days", "max_processing_days", "processing_days_display_label"];
const PAYMENT_FIELDS = ["payment_id", "receipt_id", "status", ...money("amount_gross"), ...money("amount_fees"), ...money("amount_net"), ...money("adjusted_net"), "currency", "payment_adjustments", "create_timestamp"];
const REVIEW_FIELDS = ["rating", "review", "listing_id", "transaction_id", "language", "create_timestamp"];
const CHANGED = { fields: ["listing_id", "state", "title", "url"] };
const TAXONOMY: HttpResponseMapping = {
  pick: "results", flatten: { children: "children", name: "name" }, filters: [{ path: "path", input: "search", match: "contains" }],
  page: { defaultLimit: 25, maxLimit: 100 }, fields: ["id", "path"],
};
const TAXONOMY_PROPERTIES: HttpResponseMapping = {
  pick: "results", filters: [{ path: "name", input: "search", match: "contains" }], page: { defaultLimit: 20, maxLimit: 100 },
  fields: ["property_id", "name", "is_required", "supports_attributes", "supports_variations", "is_multivalued", "max_values_allowed", "scales", "possible_values"],
};
const SEARCH: Props = { search: str, ...PAGE };
const LOCAL = ["search", "limit", "offset"];

/** A file input: a public URL, or base64. */
const source = (what: string): Props => ({
  [`${what}_url`]: d(str, "A public https URL"),
  [`${what}_base64`]: d(str, 'Or the content in base64 (an agent of Polpo passes "$file:<path>", one of its files)'),
});
const fileOf = (what: string, more: Partial<HttpFilePart> = {}): HttpFilePart => ({ url: inputOf(`${what}_url`), base64: inputOf(`${what}_base64`), ...more });
const MB = 1024 * 1024;

export const ETSY_TOOLS: McpServerTool[] = [
  // ── account and shop ──
  read({ name: "get_me", title: "Connected account", description: "The connected Etsy account: user id and shop id. Put the shop id in the server's settings (shop_id).", url: "/users/me", response: { fields: ["user_id", "shop_id"] } }),
  read({
    name: "get_shop", title: "Shop", description: "Your shop: name, title, announcement, messages to buyers, policies, currency, active listings, sales, reviews, vacation mode, URL.", url: SHOP,
    response: { fields: ["shop_id", "shop_name", "title", "announcement", "sale_message", "digital_sale_message", "policy_additional", "currency_code", "listing_active_count", "digital_listing_count", "transaction_sold_count", "review_count", "review_average", "is_vacation", "vacation_message", "accepts_custom_requests", "languages", "shipping_from_country_iso", "url"] },
  }),
  write({
    name: "update_shop", title: "Change the shop's texts", description: "Change the shop's title, announcement, messages after a sale or additional policies. Only the texts given change.", method: "PUT", url: SHOP,
    props: { title: str, announcement: str, sale_message: d(str, "Sent to buyers after a purchase"), digital_sale_message: str, policy_additional: str }, response: { fields: ["shop_id", "shop_name", "title", "announcement", "sale_message", "digital_sale_message", "policy_additional"] },
  }),
  read({ name: "find_shops", title: "Find shops", description: "Shops on Etsy by name: id, name, sales, reviews, URL.", url: "/shops", paged: true, props: { shop_name: str }, required: ["shop_name"], response: { pick: "results", fields: ["shop_id", "shop_name", "title", "listing_active_count", "transaction_sold_count", "review_count", "review_average", "url"] } }),
  read({ name: "get_holiday_preferences", title: "Holidays", description: "The holidays of the shop's country and whether the shop works on them (it moves the shipping dates).", url: `${SHOP}/holiday-preferences` }),
  write({ name: "update_holiday_preference", title: "Work on a holiday", description: "Say whether the shop processes orders on a holiday (get_holiday_preferences).", method: "PUT", url: `${SHOP}/holiday-preferences/{{input.holiday_id}}`, props: { holiday_id: int, is_working: bool }, required: ["holiday_id", "is_working"] }),
  read({ name: "list_production_partners", title: "Production partners", description: "The companies that help make the shop's items (created on Etsy).", url: `${SHOP}/production-partners`, response: { pick: "results" } }),
  read({ name: "list_economic_operators", title: "Economic operators (GPSR)", description: "The manufacturers and EU responsible persons saved for product safety (GPSR): name, contacts, address.", url: `${SHOP}/economic-operators`, response: { pick: "results" } }),
  write({ name: "create_economic_operator", title: "Add an economic operator", description: "Save a manufacturer or EU responsible person (GPSR) to use on listings; buyers see the data.", method: "POST", url: `${SHOP}/economic-operators`, props: OPERATOR, required: ["operator_name", "email", "first_line", "city", "zip", "country_iso", "phone"] }),
  write({ name: "update_economic_operator", title: "Change an economic operator", description: "Change a saved manufacturer or responsible person.", method: "PATCH", url: `${SHOP}/economic-operators/{{input.economic_operator_id}}`, props: { economic_operator_id: int, ...OPERATOR }, required: ["economic_operator_id"] }),

  // ── sections ──
  read({ name: "list_sections", title: "Shop sections", description: "The shop's sections: id, title, active listings.", url: `${SHOP}/sections`, response: { pick: "results", fields: ["shop_section_id", "title", "rank", "active_listing_count"] } }),
  read({ name: "list_section_listings", title: "Listings of a section", description: "The listings of one or more sections.", url: `${SHOP}/shop-sections/listings`, paged: true, props: { shop_section_ids: ints, ...SORT }, required: ["shop_section_ids"], response: { pick: "results", fields: LISTING_FIELDS_NO_VIEWS } }),
  write({ name: "create_section", title: "Add a section", description: "Add a section to the shop.", method: "POST", url: `${SHOP}/sections`, props: { title: str }, required: ["title"] }),
  write({ name: "update_section", title: "Rename a section", description: "Rename a section.", method: "PUT", url: `${SHOP}/sections/{{input.shop_section_id}}`, props: { shop_section_id: int, title: str }, required: ["shop_section_id", "title"] }),
  write({ name: "delete_section", title: "Delete a section", description: "Delete a section (its listings stay, without a section).", method: "DELETE", url: `${SHOP}/sections/{{input.shop_section_id}}`, props: { shop_section_id: int }, required: ["shop_section_id"] }),

  // ── shipping profiles ──
  read({ name: "list_shipping_profiles", title: "Shipping profiles", description: "The shop's shipping profiles: id, title, origin. A physical listing needs one.", url: `${SHOP}/shipping-profiles`, response: { pick: "results", fields: PROFILE_FIELDS } }),
  read({ name: "get_shipping_profile", title: "Shipping profile", description: "One shipping profile with its destinations (costs, delivery days) and upgrades.", url: PROFILE, props: { shipping_profile_id: int }, required: ["shipping_profile_id"] }),
  write({
    name: "create_shipping_profile", title: "Create a shipping profile",
    description: "Create a shipping profile with its first destination; add the others with add_shipping_destination. Delivery time: shipping_carrier_id with mail_class, or min and max_delivery_days.",
    method: "POST", url: `${SHOP}/shipping-profiles`,
    props: { title: str, origin_country_iso: d(str, "Where it ships from, e.g. IT"), origin_postal_code: d(str, "Needed when the country has postal codes"), ...COSTS, ...DESTINATION, ...DELIVERY, ...PROCESSING },
    required: ["title", "origin_country_iso", "primary_cost", "secondary_cost"],
  }),
  write({ name: "update_shipping_profile", title: "Change a shipping profile", description: "Change a profile's title, origin or processing time (costs: update_shipping_destination). It applies to every listing that uses it.", method: "PUT", url: PROFILE, props: { shipping_profile_id: int, title: str, origin_country_iso: str, origin_postal_code: str, ...PROCESSING }, required: ["shipping_profile_id"] }),
  write({ name: "delete_shipping_profile", title: "Delete a shipping profile", description: "Delete a shipping profile.", method: "DELETE", url: PROFILE, props: { shipping_profile_id: int }, required: ["shipping_profile_id"] }),
  write({ name: "add_shipping_destination", title: "Add a shipping destination", description: "Add a country or region with its costs and delivery time to a shipping profile.", method: "POST", url: `${PROFILE}/destinations`, props: { shipping_profile_id: int, ...COSTS, ...DESTINATION, ...DELIVERY }, required: ["shipping_profile_id", "primary_cost", "secondary_cost"] }),
  write({ name: "update_shipping_destination", title: "Change a shipping destination", description: "Change a destination's costs, place or delivery time (ids: get_shipping_profile).", method: "PUT", url: `${PROFILE}/destinations/{{input.shipping_profile_destination_id}}`, props: { shipping_profile_id: int, shipping_profile_destination_id: int, ...COSTS, ...DESTINATION, ...DELIVERY }, required: ["shipping_profile_id", "shipping_profile_destination_id"] }),
  write({ name: "delete_shipping_destination", title: "Delete a shipping destination", description: "Remove a destination: the profile's listings no longer ship there.", method: "DELETE", url: `${PROFILE}/destinations/{{input.shipping_profile_destination_id}}`, props: { shipping_profile_id: int, shipping_profile_destination_id: int }, required: ["shipping_profile_id", "shipping_profile_destination_id"] }),
  write({ name: "add_shipping_upgrade", title: "Add a shipping upgrade", description: "Add a faster shipping option buyers can choose at checkout.", method: "POST", url: `${PROFILE}/upgrades`, props: { shipping_profile_id: int, type: { type: "integer", enum: [0, 1], description: "0 domestic, 1 international" }, upgrade_name: str, price: num, secondary_price: d(num, "Each further item"), ...DELIVERY }, required: ["shipping_profile_id", "type", "upgrade_name", "price", "secondary_price"] }),
  write({ name: "update_shipping_upgrade", title: "Change a shipping upgrade", description: "Change a shipping upgrade.", method: "PUT", url: `${PROFILE}/upgrades/{{input.upgrade_id}}`, props: { shipping_profile_id: int, upgrade_id: int, type: { type: "integer", enum: [0, 1] }, upgrade_name: str, price: num, secondary_price: num, ...DELIVERY }, required: ["shipping_profile_id", "upgrade_id"] }),
  write({ name: "delete_shipping_upgrade", title: "Delete a shipping upgrade", description: "Delete a shipping upgrade.", method: "DELETE", url: `${PROFILE}/upgrades/{{input.upgrade_id}}`, props: { shipping_profile_id: int, upgrade_id: int }, required: ["shipping_profile_id", "upgrade_id"] }),
  read({ name: "list_shipping_carriers", title: "Shipping carriers", description: "The carriers from a country with their mail classes (for delivery times).", url: "/shipping-carriers", props: { origin_country_iso: d(str, "e.g. IT") }, required: ["origin_country_iso"], response: { pick: "results" } }),

  // ── processing times and return policies ──
  read({ name: "list_processing_profiles", title: "Processing profiles", description: "The shop's processing times (readiness_state_id): ready to ship or made to order, min and max days. Physical listings need one.", url: `${SHOP}/readiness-state-definitions`, paged: true, response: { pick: "results", fields: READINESS_FIELDS } }),
  write({ name: "create_processing_profile", title: "Create a processing profile", description: "Create a processing time: how long before an item ships.", method: "POST", url: `${SHOP}/readiness-state-definitions`, props: READINESS, required: ["readiness_state", "min_processing_time", "max_processing_time"] }),
  write({ name: "update_processing_profile", title: "Change a processing profile", description: "Change a processing time.", method: "PUT", url: `${SHOP}/readiness-state-definitions/{{input.readiness_state_id}}`, props: { readiness_state_id: int, ...READINESS }, required: ["readiness_state_id"] }),
  write({ name: "delete_processing_profile", title: "Delete a processing profile", description: "Delete a processing time.", method: "DELETE", url: `${SHOP}/readiness-state-definitions/{{input.readiness_state_id}}`, props: { readiness_state_id: int }, required: ["readiness_state_id"] }),
  read({ name: "list_return_policies", title: "Return policies", description: "The shop's return policies: id, accepts returns / exchanges, deadline in days.", url: `${SHOP}/policies/return`, response: { pick: "results", fields: ["return_policy_id", "accepts_returns", "accepts_exchanges", "return_deadline"] } }),
  read({ name: "list_return_policy_listings", title: "Listings of a return policy", description: "The listings that use a return policy.", url: `${SHOP}/policies/return/{{input.return_policy_id}}/listings`, props: { return_policy_id: int }, required: ["return_policy_id"], response: { pick: "results", fields: LISTING_FIELDS_NO_VIEWS } }),
  write({ name: "create_return_policy", title: "Create a return policy", description: "Create a return policy.", method: "POST", url: `${SHOP}/policies/return`, props: RETURNS, required: ["accepts_returns", "accepts_exchanges"] }),
  write({ name: "update_return_policy", title: "Change a return policy", description: "Change a return policy: it applies to every listing that uses it.", method: "PUT", url: `${SHOP}/policies/return/{{input.return_policy_id}}`, props: { return_policy_id: int, ...RETURNS }, required: ["return_policy_id", "accepts_returns", "accepts_exchanges"] }),
  write({ name: "consolidate_return_policies", title: "Merge two return policies", description: "Move every listing from one return policy to another and delete the first.", method: "POST", url: `${SHOP}/policies/return/consolidate`, props: { source_return_policy_id: d(int, "Goes away"), destination_return_policy_id: int }, required: ["source_return_policy_id", "destination_return_policy_id"], destructive: true }),
  write({ name: "delete_return_policy", title: "Delete a return policy", description: "Delete a return policy no listing uses.", method: "DELETE", url: `${SHOP}/policies/return/{{input.return_policy_id}}`, props: { return_policy_id: int }, required: ["return_policy_id"] }),

  // ── listings ──
  read({
    name: "list_listings", title: "Shop listings", description: "Your shop's listings by state (default active): id, title, quantity, price, views, favorites. `count` is the total.", url: `${SHOP}/listings`, paged: true,
    props: { state: oneOf("active", "inactive", "sold_out", "draft", "expired", "removed"), ...SORT }, query: { state: '{{input.state ?? "active"}}' }, response: { pick: "results", fields: LISTING_FIELDS },
  }),
  read({ name: "list_featured_listings", title: "Featured listings", description: "The listings featured at the top of your shop.", url: `${SHOP}/listings/featured`, paged: true, response: { pick: "results", fields: LISTING_FIELDS_NO_VIEWS } }),
  read({ name: "list_shop_active_listings", title: "Active listings of any shop", description: "The active listings of a shop (another seller's too), searched by keywords.", url: "/shops/{{input.shop_id}}/listings/active", paged: true, props: { shop_id: d(int, "find_shops"), keywords: str, ...SORT }, required: ["shop_id"], response: { pick: "results", fields: PUBLIC_LISTING_FIELDS } }),
  read({
    name: "get_listing", title: "Listing", description: "One listing with everything: texts, price, tags, materials, policies, sizes, safety, images.", url: "/listings/{{input.listing_id}}",
    props: { listing_id: int, includes: d(str, "Extra parts, comma-separated: Images (default), Shop, User, Videos, Translations, Personalization, BuyerPrice"), language: str }, query: { includes: '{{input.includes ?? "Images"}}' }, required: ["listing_id"],
    response: {
      fields: [
        ...LISTING_FIELDS, "description", "materials", "who_made", "when_made", "is_supply", "is_customizable", "is_personalizable", "should_auto_renew", "is_taxable", "listing_type", "shop_section_id", "return_policy_id", "readiness_state_id",
        "has_variations", "production_partners", "item_weight", "item_weight_unit", "item_length", "item_width", "item_height", "item_dimensions_unit", "file_data", "ending_timestamp", "gpsr_manufacturer_type", "gpsr_manufacturer_id", "gpsr_responsible_person_type", "gpsr_responsible_person_id", "gpsr_safety_warnings",
        "images[*].listing_image_id", "images[*].url_570xN", "videos", "translations", "personalization", "shop", "user", "buyer_price",
      ],
    },
  }),
  read({ name: "get_listings", title: "Several listings", description: "Up to 100 listings by id (any shop).", url: "/listings/batch", props: { listing_ids: ints, includes: str }, required: ["listing_ids"], response: { pick: "results", fields: [...LISTING_FIELDS, "shop_id", "images"] } }),
  read({ name: "get_listings_shipping", title: "Shipping of several listings", description: "The shipping data of up to 100 of your listings.", url: "/listings/batch/shipping", props: { listing_ids: ints }, required: ["listing_ids"], response: { pick: "results" } }),
  read({
    name: "search_marketplace", title: "Search Etsy", description: "Active listings across Etsy (any shop): keywords, price range, category, place. Useful to check prices and competitors.", url: "/listings/active", paged: true,
    props: { keywords: str, min_price: num, max_price: num, taxonomy_id: int, shop_location: d(str, "e.g. Italy"), currency: str, buyer_country: str, ...SORT }, required: ["keywords"], response: { pick: "results", fields: PUBLIC_LISTING_FIELDS },
  }),
  write({
    name: "create_draft_listing", title: "Create a draft listing",
    description: "Create a listing as a draft (never published here: activate it with update_listing). Then add photos (upload_listing_image) and attributes. Price in the shop's currency (e.g. 24.5). "
      + "Physical items need a shipping_profile_id and a readiness_state_id.",
    method: "POST", url: `${SHOP}/listings`,
    props: { price: num, quantity: { type: "integer", minimum: 1 }, ...LISTING_PROPS, readiness_state_id: d(int, "list_processing_profiles (physical)"), styles: { ...strs, maxItems: 2 }, is_customizable: d(bool, "Buyers may ask for a custom order"), processing_min: int, processing_max: int },
    required: ["title", "description", "price", "quantity", "who_made", "when_made", "taxonomy_id"],
    defaults: { is_supply: "{{input.is_supply ?? false}}", type: '{{input.type ?? "physical"}}' }, response: CHANGED,
  }),
  write({
    name: "update_listing", title: "Change a listing",
    description: "Change a listing's data or state; only the fields given change. Price, quantity and SKU: update_listing_inventory. Setting a draft to active publishes it on Etsy, which charges its listing fee.",
    method: "PATCH", url: LISTING, props: { listing_id: int, state: oneOf("active", "inactive"), ...LISTING_PROPS }, required: ["listing_id"], destructive: true, response: CHANGED,
  }),
  write({ name: "delete_listing", title: "Delete a listing", description: "Delete a listing for good (draft, inactive, expired, sold out or active).", method: "DELETE", url: "/listings/{{input.listing_id}}", props: listingId, required: ["listing_id"] }),

  // ── inventory and variations ──
  read({ name: "get_listing_inventory", title: "Listing inventory", description: "A listing's products (variations): SKU, property values, offerings (price, quantity, enabled, processing profile). Read it before update_listing_inventory.", url: "/listings/{{input.listing_id}}/inventory", props: listingId, required: ["listing_id"], response: { fields: ["products", "price_on_property", "quantity_on_property", "sku_on_property", "readiness_state_on_property"] } }),
  read({ name: "get_listings_inventory", title: "Inventory of several listings", description: "The inventory of up to 100 of your listings.", url: "/listings/batch/inventory", props: { listing_ids: ints }, required: ["listing_ids"], response: { pick: "results" } }),
  write({
    name: "update_listing_inventory", title: "Change prices, quantities and variations",
    description: "Replace a listing's whole inventory: products left out are removed. Start from get_listing_inventory, leave out product_id, offering_id, is_deleted, scale_name and value_pairs, and write the price as a number (amount / divisor). Up to 3 variations.",
    method: "PUT", url: "/listings/{{input.listing_id}}/inventory", body: "json",
    props: {
      listing_id: int,
      products: {
        type: "array", description: "One without variations", items: {
          type: "object", required: ["offerings"], properties: {
            sku: str,
            property_values: { type: "array", description: "Ids: get_taxonomy_properties", items: { type: "object", required: ["property_id", "value_ids", "values"], properties: { property_id: int, property_name: str, scale_id: int, value_ids: ints, values: strs } } },
            offerings: { type: "array", items: { type: "object", required: ["price", "quantity", "is_enabled"], properties: { price: num, quantity: int, is_enabled: bool, readiness_state_id: d(int, "Needed for physical items") } } },
          },
        },
      },
      price_on_property: d(ints, "Property ids that change the price"), quantity_on_property: ints, sku_on_property: ints, readiness_state_on_property: ints,
      max_variations_supported: { ...oneOf("2", "3"), description: "3 to send three variations" },
    },
    query: { max_variations_supported: "{{input.max_variations_supported}}" }, required: ["listing_id", "products"], destructive: true,
    response: { fields: ["products", "price_on_property", "quantity_on_property", "sku_on_property", "readiness_state_on_property"] },
  }),
  read({ name: "list_listing_attributes", title: "Listing attributes", description: "A listing's attributes (color, occasion, size…): property, values, scale.", url: `${LISTING}/properties`, props: listingId, required: ["listing_id"], response: { pick: "results" } }),
  write({ name: "set_listing_attribute", title: "Set a listing attribute", description: "Set an attribute of a listing (ids and values: get_taxonomy_properties of its category).", method: "PUT", url: `${LISTING}/properties/{{input.property_id}}`, props: { listing_id: int, property_id: int, value_ids: ints, values: strs, scale_id: int }, required: ["listing_id", "property_id", "value_ids", "values"] }),
  write({ name: "delete_listing_attribute", title: "Remove a listing attribute", description: "Remove an attribute of a listing.", method: "DELETE", url: `${LISTING}/properties/{{input.property_id}}`, props: { listing_id: int, property_id: int }, required: ["listing_id", "property_id"] }),
  read({ name: "list_variation_images", title: "Variation photos", description: "Which photo each variation of a listing shows.", url: `${LISTING}/variation-images`, props: listingId, required: ["listing_id"], response: { pick: "results" } }),
  write({
    name: "set_variation_images", title: "Set the variation photos", description: "Link photos to variation values (one property). It replaces every link the listing had.", method: "POST", url: `${LISTING}/variation-images`, body: "json",
    props: { listing_id: int, variation_images: { type: "array", items: { type: "object", required: ["property_id", "value_id", "image_id"], properties: { property_id: int, value_id: int, image_id: int } } } }, required: ["listing_id", "variation_images"], destructive: true,
  }),

  // ── photos, videos, digital files ──
  read({ name: "list_listing_images", title: "Listing photos", description: "A listing's photos in order: id, alt text, URL, size.", url: "/listings/{{input.listing_id}}/images", props: listingId, required: ["listing_id"], response: { pick: "results", fields: IMAGE_FIELDS } }),
  write({
    name: "upload_listing_image", title: "Add a photo", description: "Add a photo to a listing (up to 20; at least 2000 px on the short side is best), or put back one it had (listing_image_id).", method: "POST", url: `${LISTING}/images`,
    props: { listing_id: int, ...source("image"), listing_image_id: int, rank: d(int, "Position, 1 = main photo"), overwrite: d(bool, "Replace the photo at that rank"), is_watermarked: bool, alt_text: d(str, "At most 500 characters") }, required: ["listing_id"],
    fileInputs: ["image_url", "image_base64"], files: { image: fileOf("image", { accept: ["image/"], maxBytes: 20 * MB }) }, response: { fields: IMAGE_FIELDS },
  }),
  write({ name: "delete_listing_image", title: "Delete a photo", description: "Delete a photo of a listing.", method: "DELETE", url: `${LISTING}/images/{{input.listing_image_id}}`, props: { listing_id: int, listing_image_id: int }, required: ["listing_id", "listing_image_id"] }),
  read({ name: "list_listing_videos", title: "Listing videos", description: "A listing's video.", url: "/listings/{{input.listing_id}}/videos", props: listingId, required: ["listing_id"], response: { pick: "results", fields: VIDEO_FIELDS } }),
  write({
    name: "upload_listing_video", title: "Add a video", description: "Add a video to a listing (one, 5 to 15 seconds, no audio, up to 100 MB), or put back one it had (video_id).", method: "POST", url: `${LISTING}/videos`,
    props: { listing_id: int, ...source("video"), video_id: int, name: d(str, "File name, with a new video") }, required: ["listing_id"],
    fileInputs: ["video_url", "video_base64"], files: { video: fileOf("video", { filename: inputOf("name"), accept: ["video/"], maxBytes: 100 * MB }) }, response: { fields: VIDEO_FIELDS },
  }),
  write({ name: "delete_listing_video", title: "Delete a video", description: "Delete a listing's video.", method: "DELETE", url: `${LISTING}/videos/{{input.video_id}}`, props: { listing_id: int, video_id: int }, required: ["listing_id", "video_id"] }),
  read({ name: "list_listing_files", title: "Digital files", description: "The files buyers download from a digital listing.", url: `${LISTING}/files`, props: listingId, required: ["listing_id"], response: { pick: "results", fields: FILE_FIELDS } }),
  write({
    name: "upload_listing_file", title: "Add a digital file", description: "Add a file to a digital listing (up to 5 of 20 MB), or put back one it had (listing_file_id).", method: "POST", url: `${LISTING}/files`,
    props: { listing_id: int, ...source("file"), listing_file_id: int, name: d(str, "File name, with a new file"), rank: int }, required: ["listing_id"],
    fileInputs: ["file_url", "file_base64"], files: { file: fileOf("file", { filename: inputOf("name"), maxBytes: 20 * MB }) }, response: { fields: FILE_FIELDS },
  }),
  write({ name: "delete_listing_file", title: "Delete a digital file", description: "Delete a file of a digital listing (the last one makes it a physical listing).", method: "DELETE", url: `${LISTING}/files/{{input.listing_file_id}}`, props: { listing_id: int, listing_file_id: int }, required: ["listing_id", "listing_file_id"] }),

  // ── personalization and translations ──
  read({ name: "get_listing_personalization", title: "Personalization", description: "What a listing asks buyers who personalize it.", url: "/listings/{{input.listing_id}}/personalization", props: listingId, required: ["listing_id"] }),
  write({
    name: "set_listing_personalization", title: "Set the personalization", description: "Set the questions for buyers who personalize an item: text, a list of options or files to upload. It replaces the ones the listing had.", method: "POST", url: `${LISTING}/personalization`, body: "json",
    props: {
      listing_id: int,
      personalization_questions: {
        type: "array", items: {
          type: "object", required: ["question_text", "question_type", "required"], properties: {
            question_id: d(int, "To keep an existing one"), question_text: str, instructions: str, question_type: oneOf("text_input", "dropdown", "unlabeled_upload", "labeled_upload"), required: bool,
            max_allowed_characters: int, max_allowed_files: int, options: { type: "array", items: { type: "object", required: ["label"], properties: { option_id: int, label: str } } }, add_on_price: num,
          },
        },
      },
      supports_multiple_personalization_questions: d(bool, "True to send more than one question"),
    },
    query: { supports_multiple_personalization_questions: "{{input.supports_multiple_personalization_questions}}" }, required: ["listing_id", "personalization_questions"], destructive: true,
  }),
  write({ name: "delete_listing_personalization", title: "Remove the personalization", description: "Remove every personalization question of a listing.", method: "DELETE", url: `${LISTING}/personalization`, props: listingId, required: ["listing_id"] }),
  read({ name: "get_listing_translation", title: "Listing translation", description: "A listing's title, description and tags in a language.", url: `${LISTING}/translations/{{input.language}}`, props: { listing_id: int, language: str }, required: ["listing_id", "language"] }),
  write({ name: "create_listing_translation", title: "Translate a listing", description: "Add a listing's translation in a language of the shop.", method: "POST", url: `${LISTING}/translations/{{input.language}}`, props: TRANSLATION, required: ["listing_id", "language", "title", "description"] }),
  write({ name: "update_listing_translation", title: "Change a translation", description: "Change a listing's translation.", method: "PUT", url: `${LISTING}/translations/{{input.language}}`, props: TRANSLATION, required: ["listing_id", "language", "title", "description"] }),

  // ── orders ──
  read({
    name: "list_receipts", title: "Orders", description: "The shop's orders (receipts), newest first: id, buyer, country, paid / shipped, totals.", url: `${SHOP}/receipts`, paged: true,
    props: { was_paid: bool, was_shipped: bool, was_delivered: bool, was_canceled: bool, min_created: epoch, max_created: epoch, min_last_modified: epoch, max_last_modified: epoch, sort_on: oneOf("created", "updated", "receipt_id"), sort_order: oneOf("asc", "desc") },
    query: { sort_on: '{{input.sort_on ?? "created"}}', sort_order: '{{input.sort_order ?? "desc"}}' }, response: { pick: "results", fields: RECEIPT_FIELDS },
  }),
  read({
    name: "get_receipt", title: "Order", description: "One order: buyer, address, totals, the items bought (listing, quantity, price, variations and personalization) and its shipments with tracking.", url: `${SHOP}/receipts/{{input.receipt_id}}`, props: { receipt_id: int }, required: ["receipt_id"],
    response: {
      fields: [
        ...RECEIPT_FIELDS, "formatted_address", "gift_message", "is_gift", ...money("discount_amt"), ...money("total_tax_cost"), "refunds",
        "transactions[*].transaction_id", "transactions[*].listing_id", "transactions[*].title", "transactions[*].quantity", "transactions[*].price", "transactions[*].variations", "transactions[*].expected_ship_date", "shipments",
      ],
    },
  }),
  write({ name: "update_receipt", title: "Mark an order paid or shipped", description: "Mark an order as paid or shipped (or not). To ship with a tracking code use add_tracking.", method: "PUT", url: `${SHOP}/receipts/{{input.receipt_id}}`, props: { receipt_id: int, was_shipped: bool, was_paid: bool }, required: ["receipt_id"], response: { fields: ["receipt_id", "status", "is_paid", "is_shipped"] } }),
  write({
    name: "add_tracking", title: "Mark as shipped (tracking)", description: "Add a tracking code to an order: Etsy marks it shipped and emails the buyer.", method: "POST", url: `${SHOP}/receipts/{{input.receipt_id}}/tracking`, body: "json",
    props: {
      receipt_id: int, tracking_code: str, carrier_name: d(str, "e.g. poste-italiane, brt, gls, dhl, ups"), note_to_buyer: str, send_bcc: d(bool, "A copy of the buyer's email to the seller"), ship_date: str, mail_class: str,
      weight: num, weight_units: str, length: num, width: num, height: num, dimension_units: str, shipping_label_cost: num, shipping_label_currency: str,
      ship_from_country: str, ship_to_country: str, incoterm: d(str, "DDU, DDP"), customs_data: { type: "array", items: { type: "object", properties: { country_of_origin: str, declared_value: num, HS_code: str } } }, duty_amount: num, duty_currency: str,
    },
    required: ["receipt_id", "tracking_code", "carrier_name"], defaults: { send_bcc: "{{input.send_bcc ?? false}}" }, response: { fields: ["receipt_id", "is_shipped", "shipments"] },
  }),
  read({ name: "list_transactions", title: "Items sold", description: "Every item sold in the shop: listing, quantity, price, variations, dates.", url: `${SHOP}/transactions`, paged: true, response: { pick: "results", fields: TRANSACTION_FIELDS } }),
  read({ name: "list_listing_transactions", title: "Sales of a listing", description: "The sales of one listing.", url: `${LISTING}/transactions`, paged: true, props: listingId, required: ["listing_id"], response: { pick: "results", fields: TRANSACTION_FIELDS } }),
  read({ name: "get_transaction", title: "Item sold", description: "One item sold.", url: `${SHOP}/transactions/{{input.transaction_id}}`, props: { transaction_id: int }, required: ["transaction_id"], response: { fields: TRANSACTION_FIELDS } }),

  // ── payments ──
  read({ name: "get_receipt_payments", title: "Payment of an order", description: "An order's payment: gross, fees, net, refunds (adjustments), status.", url: `${SHOP}/receipts/{{input.receipt_id}}/payments`, props: { receipt_id: int }, required: ["receipt_id"], response: { pick: "results", fields: PAYMENT_FIELDS } }),
  read({ name: "get_payments", title: "Payments", description: "Payments by id: gross, fees, net, refunds, status.", url: `${SHOP}/payments`, props: { payment_ids: ints }, required: ["payment_ids"], response: { pick: "results", fields: PAYMENT_FIELDS } }),
  read({
    name: "list_ledger_entries", title: "Payment ledger", description: "The payment account between two dates (about a month at a time): sales, fees, refunds, deposits with the balance.", url: `${SHOP}/payment-account/ledger-entries`, paged: true,
    props: { min_created: epoch, max_created: epoch }, required: ["min_created", "max_created"], response: { pick: "results", fields: ["entry_id", "amount", "balance", "currency", "description", "ledger_type", "reference_type", "reference_id", "create_date"] },
  }),
  read({ name: "list_ledger_payments", title: "Payments of ledger entries", description: "The payments behind some ledger entries.", url: `${SHOP}/payment-account/ledger-entries/payments`, props: { ledger_entry_ids: ints }, required: ["ledger_entry_ids"], response: { pick: "results", fields: PAYMENT_FIELDS } }),

  // ── reviews ──
  read({ name: "list_reviews", title: "Reviews", description: "The shop's reviews, newest first: rating, text, listing, date.", url: `${SHOP}/reviews`, paged: true, props: { min_created: epoch, max_created: epoch }, response: { pick: "results", fields: REVIEW_FIELDS } }),
  read({ name: "list_listing_reviews", title: "Reviews of a listing", description: "The reviews of one listing (any shop).", url: "/listings/{{input.listing_id}}/reviews", paged: true, props: { listing_id: int, min_created: epoch, max_created: epoch }, required: ["listing_id"], response: { pick: "results", fields: REVIEW_FIELDS.filter((f) => f !== "transaction_id") } }),

  // ── categories ──
  read({ name: "list_taxonomy", title: "Categories", description: "Etsy's categories for listings (taxonomy_id), at every level: id and path. Search by an English word in the path (e.g. lamp).", url: "/seller-taxonomy/nodes", props: SEARCH, local: LOCAL, response: TAXONOMY }),
  read({ name: "get_taxonomy_properties", title: "Attributes of a category", description: "The attributes and variations a category supports, with their ids, scales and possible values.", url: "/seller-taxonomy/nodes/{{input.taxonomy_id}}/properties", props: { taxonomy_id: int, supports_variations: bool, supports_attributes: bool, ...SEARCH }, required: ["taxonomy_id"], local: LOCAL, response: TAXONOMY_PROPERTIES }),
  read({ name: "list_buyer_taxonomy", title: "Buyer categories", description: "The categories buyers browse (they differ from list_taxonomy, the ones for listings).", url: "/buyer-taxonomy/nodes", props: SEARCH, local: LOCAL, response: TAXONOMY }),
  read({ name: "get_buyer_taxonomy_properties", title: "Filters of a buyer category", description: "The filters of a buyer category with their values.", url: "/buyer-taxonomy/nodes/{{input.taxonomy_id}}/properties", props: { taxonomy_id: int, ...SEARCH }, required: ["taxonomy_id"], local: LOCAL, response: TAXONOMY_PROPERTIES }),
];
