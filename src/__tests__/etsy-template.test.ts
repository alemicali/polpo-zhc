/**
 * The Etsy template against Etsy's own OpenAPI spec (fixtures/etsy-openapi-v3.json: every operation
 * with its inputs, scopes and response fields, extracted from
 * https://www.etsy.com/openapi/generated/oas/3.0.0.json). A tool that drifts from the spec, or an
 * operation nobody covers, fails here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ETSY_TEMPLATE } from "../mcp-servers/templates/index.js";
import { executeHttpTool } from "../mcp-servers/http-executor.js";
import { withoutFileContents } from "../mcp-servers/file-parts.js";
import { mcpToolDefinition } from "../mcp-servers/runtime.js";
import { normalizeSpec, specProblems } from "../mcp-servers/validate.js";
import type { McpServerTool } from "../mcp-servers/types.js";

interface Param { type: string; required?: boolean; enum?: Array<string | number | null> }
interface Op { id: string; method: string; path: string; scopes?: string[]; query?: Record<string, Param>; contentType?: string; body?: Record<string, Param>; response?: string[] }
const OPS = JSON.parse(readFileSync(new URL("./fixtures/etsy-openapi-v3.json", import.meta.url), "utf-8")) as Op[];
const spec = normalizeSpec(ETSY_TEMPLATE.spec);
const tool = (name: string) => spec.tools.find((t) => t.name === name)!;

/** Operations without a tool of their own, and why. */
const LEFT_OUT: Record<string, string> = {
  ping: "health check", tokenScopes: "about the token, not the shop",
  getUser: "the owner's email: personal data the shop's tools do not need", getUserAddress: "the owner's home addresses: same", getUserAddresses: "the owner's home addresses: same",
  getShopByOwnerUserId: "get_me gives the shop id, get_shop the shop",
  getListingImage: "in list_listing_images", getListingVideo: "in list_listing_videos", getListingFile: "in list_listing_files",
  getListingProduct: "in get_listing_inventory", getListingProperty: "in list_listing_attributes",
  getShopPaymentAccountLedgerEntry: "in list_ledger_entries", getShopReceiptTransactionsByReceipt: "in get_receipt", getListingsByShopReceipt: "get_receipt has the listing ids, get_listings the listings",
  getShopEconomicOperator: "in list_economic_operators", getShopReturnPolicy: "in list_return_policies", getShopSection: "in list_sections",
  getShopReadinessStateDefinition: "in list_processing_profiles",
  getShopShippingProfileDestinationsByShippingProfile: "in get_shipping_profile", getShopShippingProfileUpgrades: "in get_shipping_profile",
};
/** Spec inputs a tool does not offer, and why. */
const INPUTS_LEFT_OUT = new Set([
  "getListing.allow_suggested_title", "findAllListingsActive.is_safe", "getListingInventory.show_deleted", "getListingInventory.includes", "getListingsByShop.includes",
  "getListingsByListingIds.currency", "getListingsByListingIds.buyer_country", "updateListingInventory.enable_scale_validation",
  "createReceiptShipment.revenue_eligibility", // a deal between Etsy and shipping vendors
]);

const shape = (url: string) => url.replace(/\{\{[^}]+\}\}/g, "{}").replace(/\{[^{}]*\}/g, "{}");
const opOf = (t: McpServerTool) => {
  const found = OPS.filter((o) => o.method === t.http!.method && shape(o.path) === shape(t.http!.url));
  expect(found.map((o) => o.id), t.name).toHaveLength(1);
  return found[0]!;
};

describe("Etsy template against Etsy's OpenAPI spec", () => {
  it("covers every operation, or says why not; one tool per operation", () => {
    const covered = spec.tools.map((t) => opOf(t).id);
    expect(new Set(covered).size).toBe(covered.length);
    expect(covered.filter((id) => LEFT_OUT[id])).toEqual([]);
    expect(OPS.map((o) => o.id).filter((id) => !covered.includes(id) && !LEFT_OUT[id])).toEqual([]);
    expect(Object.keys(LEFT_OUT).filter((id) => !OPS.some((o) => o.id === id))).toEqual([]);
    expect(specProblems(spec)).toEqual([]);
  });

  it("every tool sends only inputs the operation has, all the required ones, in the right encoding, with matching types and values", () => {
    const unknownFields: string[] = [];
    for (const t of spec.tools) {
      const op = opOf(t);
      const http = t.http!;
      const local = !!http.response?.page; // limit / offset / search page the answer here
      const query = http.query ?? {};
      const body = { ...((http.body ?? {}) as Record<string, unknown>), ...(http.files ?? {}) };
      expect(Object.keys(query).filter((k) => !op.query?.[k]), `${t.name} query`).toEqual([]);
      expect(Object.keys(body).filter((k) => !op.body?.[k]), `${t.name} body`).toEqual([]);
      const required = (t.inputSchema.required ?? []) as string[];
      const missing = [...Object.entries(op.query ?? {}), ...Object.entries(op.body ?? {})].filter(([k, p]) => p.required && !required.includes(k)).map(([k]) => k);
      expect(missing, `${t.name} required`).toEqual([]);
      const offered = new Set([...Object.keys(query), ...Object.keys(body)]);
      const unused = [...Object.keys(op.query ?? {}), ...Object.keys(op.body ?? {})].filter((k) => !offered.has(k) && !INPUTS_LEFT_OUT.has(`${op.id}.${k}`));
      expect(unused, `${t.name} leaves out`).toEqual([]);
      if (op.contentType) expect(http.bodyType ?? "json", t.name).toBe({ "application/json": "json", "application/x-www-form-urlencoded": "form", "multipart/form-data": "multipart" }[op.contentType]);
      for (const [name, p] of Object.entries((t.inputSchema.properties ?? {}) as Record<string, { type?: string; enum?: Array<string | number> }>)) {
        const s = op.query?.[name] ?? op.body?.[name];
        if (!s || (local && (name === "limit" || name === "offset"))) continue;
        if (name !== "includes") expect(p.type, `${t.name}.${name}`).toBe(s.type);
        if (p.enum && s.enum) expect(p.enum.filter((v) => !s.enum!.includes(v)), `${t.name}.${name} values`).toEqual([]);
      }
      // the fields the model sees exist in the answer (nested paths: their first part)
      const list = http.response?.pick === "results";
      const known = new Set((op.response ?? []).map((f) => (list ? f.replace(/^results\./, "") : f)));
      const made = http.response?.flatten ? ["path"] : [];
      const unknown = (http.response?.fields ?? []).map((f) => f.split(/[.[]/)[0]!).filter((f) => !known.has(f) && !made.includes(f));
      if (known.size) unknownFields.push(...unknown.map((f) => `${t.name}.${f}`));
      if (list) expect(op.response, t.name).toContain("results");
    }
    expect(unknownFields).toEqual([]);
  });

  it("asks for every permission its tools need and nothing else; every write waits for a person, deletes are marked destructive", () => {
    const needed = new Set(spec.tools.flatMap((t) => opOf(t).scopes ?? []));
    const auth = spec.auth;
    if (auth.type !== "oauth2_authorization_code") throw new Error("auth");
    expect([...(auth.scopes ?? [])].sort()).toEqual([...needed].sort());
    for (const t of spec.tools) {
      expect(!!t.requiresApproval, t.name).toBe(t.http!.method !== "GET");
      if (t.http!.method === "DELETE") expect(t.annotations?.destructiveHint, t.name).toBe(true);
    }
  });

  it("stays affordable: every agent that may use it carries all the definitions", () => {
    const chars = JSON.stringify(spec.tools.map((t) => mcpToolDefinition(t))).length;
    expect(chars).toBeLessThan(65_000);
  });
});

describe("Etsy tools at work (mocked API)", () => {
  const resolve = async () => ["93.184.216.34"];
  const secret = async (n: string) => ({ keystring: "ks-full", shared_secret: "ss-full", refresh_token: "rt-full" })[n];
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
  function api(answer: (url: URL, init: RequestInit) => Response | undefined) {
    const seen: Array<{ url: URL; init: RequestInit }> = [];
    const fetch = vi.fn(async (raw: string, init: RequestInit) => {
      const url = new URL(raw);
      if (url.pathname.endsWith("/oauth/token")) return new Response(JSON.stringify({ access_token: "1.at", expires_in: 3600 }), { status: 200 });
      seen.push({ url, init });
      return answer(url, init) ?? new Response("{}", { status: 200 });
    });
    return { seen, opts: { secret, fetch, resolve, settings: { shop_id: "555" }, sleep: async () => undefined } };
  }

  it("create_shipping_profile: a form with only the fields given", async () => {
    const { seen, opts } = api(() => undefined);
    const r = await executeHttpTool(spec, tool("create_shipping_profile"), { title: "Italia", origin_country_iso: "IT", origin_postal_code: "91100", primary_cost: 6.5, secondary_cost: 0, destination_country_iso: "IT", min_delivery_days: 2, max_delivery_days: 4 }, opts);
    expect(r.ok, r.error).toBe(true);
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.url.pathname).toBe("/v3/application/shops/555/shipping-profiles");
    expect(Object.fromEntries(new URLSearchParams(String(seen[0]!.init.body)))).toEqual({
      title: "Italia", origin_country_iso: "IT", origin_postal_code: "91100", primary_cost: "6.5", secondary_cost: "0", destination_country_iso: "IT", min_delivery_days: "2", max_delivery_days: "4",
    });
  });

  it("list_taxonomy: a category at any level, with its path", async () => {
    const tree = [{ id: 891, name: "Home & Living", children: [{ id: 1000, name: "Lighting", children: [{ id: 1001, name: "Lamps", children: [] }] }] }, { id: 1, name: "Accessories", children: [] }];
    const { opts } = api(() => new Response(JSON.stringify({ count: 2, results: tree }), { status: 200 }));
    const r = await executeHttpTool(spec, tool("list_taxonomy"), { search: "lamp" }, opts);
    expect(JSON.parse(r.text)).toEqual({ items: [{ id: 1001, path: "Home & Living > Lighting > Lamps" }], total: 1, offset: 0, limit: 25 });
  });

  it("lists of ids go comma-separated in the query; JSON bodies keep their shape and the query-only inputs stay out of them", async () => {
    const { seen, opts } = api(() => undefined);
    await executeHttpTool(spec, tool("get_listings"), { listing_ids: [1, 2, 3] }, opts);
    expect(seen[0]!.url.searchParams.get("listing_ids")).toBe("1,2,3");
    const products = [{ sku: "A", offerings: [{ price: 24.5, quantity: 2, is_enabled: true, readiness_state_id: 9 }] }];
    await executeHttpTool(spec, tool("update_listing_inventory"), { listing_id: 7, products, max_variations_supported: "3" }, opts);
    expect(seen[1]!.url.search).toBe("?max_variations_supported=3");
    expect(JSON.parse(String(seen[1]!.init.body))).toEqual({ products });
  });

  it("upload_listing_image: from base64 or a public URL, as multipart; the log shows the file, not its bytes", async () => {
    const { seen, opts } = api((url) => (url.host === "cdn.test" ? new Response(new Uint8Array(PNG), { status: 200, headers: { "content-type": "application/octet-stream" } }) : undefined));
    const a = await executeHttpTool(spec, tool("upload_listing_image"), { listing_id: 7, image_base64: PNG.toString("base64"), rank: 1, alt_text: "Lampada" }, opts);
    expect(a.ok, a.error).toBe(true);
    const form = seen[0]!.init.body as FormData;
    expect([form.get("rank"), form.get("alt_text"), form.has("listing_id"), form.has("image_base64")]).toEqual(["1", "Lampada", false, false]);
    const file = form.get("image") as File;
    expect([file.name, file.type, Buffer.from(await file.arrayBuffer()).equals(PNG)]).toEqual(["image.png", "image/png", true]);
    expect((seen[0]!.init.headers as Record<string, string>)["content-type"]).toBeUndefined(); // fetch adds the boundary
    expect(a.request?.body).toBe(JSON.stringify({ rank: "1", alt_text: "Lampada", image: `[image.png, image/png, ${PNG.length} bytes]` }));
    const b = await executeHttpTool(spec, tool("upload_listing_image"), { listing_id: 7, image_url: "https://cdn.test/foto/lampada.png" }, opts);
    expect(b.ok, b.error).toBe(true);
    // the download carries none of the server's credentials
    expect(seen[1]!.url.host).toBe("cdn.test");
    expect(seen[1]!.init.headers).toBeUndefined();
    expect(((seen[2]!.init.body as FormData).get("image") as File).name).toBe("lampada.png");
    // a photo the listing already had: no file at all
    await executeHttpTool(spec, tool("upload_listing_image"), { listing_id: 7, listing_image_id: 5 }, opts);
    expect([...(seen[3]!.init.body as FormData).keys()]).toEqual(["listing_image_id"]);
  });

  it("a file that is not what it should be, too big or from a private address never reaches Etsy", async () => {
    const { seen, opts } = api((url) => (url.host === "hop.test" ? new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }) : new Response("<html>not a photo</html>", { status: 200, headers: { "content-type": "text/html" } })));
    const up = (input: Record<string, unknown>) => executeHttpTool(spec, tool("upload_listing_image"), { listing_id: 7, ...input }, opts);
    expect((await up({ image_url: "https://cdn.test/x" })).error).toMatch(/it is text\/html, not image\//);
    expect((await up({ image_url: "http://cdn.test/x.png" })).error).toMatch(/only public https/);
    expect((await up({ image_url: "https://127.0.0.1/x.png" })).error).toMatch(/private or local address/);
    expect((await up({ image_url: "https://hop.test/x.png" })).error).toMatch(/private or local address/);
    expect((await up({ image_base64: "not base64!" })).error).toMatch(/not base64/);
    expect((await up({ image_base64: "A".repeat(28 * 1024 * 1024) })).error).toMatch(/over 20 MB/);
    expect(seen.filter((s) => s.url.host === "openapi.etsy.com")).toEqual([]);
  });

  it("a multipart tool must say where its files come from; approvals keep a file's size, not its bytes", () => {
    const http = { method: "POST", url: "/x", files: { f: { filename: "a" } } };
    const make = (h: Record<string, unknown>) => () => normalizeSpec({ name: "x", baseUrl: "https://a.test", allowedDomains: ["a.test"], tools: [{ name: "t", description: "d", kind: "http", http: h }] });
    expect(make(http)).toThrow(/needs bodyType "multipart"/);
    expect(make({ ...http, bodyType: "multipart" })).toThrow(/needs base64 or url/);
    expect(specProblems(make({ ...http, bodyType: "multipart", files: { f: { url: "{{input.nope}}" } } })())).toEqual(["t: {{input.nope}} is not an input property"]);
    const text = "Una lampada, fatta a mano. ".repeat(200);
    expect(withoutFileContents({ a: 1, text, image_base64: "QUJD".repeat(1000), list: ["x"] })).toEqual({ a: 1, text, image_base64: "[file, 3 KB]", list: ["x"] });
  });

  it("delete_section: an empty answer says it is done", async () => {
    const { seen, opts } = api(() => new Response(null, { status: 204 }));
    const r = await executeHttpTool(spec, tool("delete_section"), { shop_section_id: 3 }, opts);
    expect([seen[0]!.init.method, seen[0]!.init.body, r.ok, r.text]).toEqual(["DELETE", undefined, true, "Done (204, no content)"]);
  });
});
