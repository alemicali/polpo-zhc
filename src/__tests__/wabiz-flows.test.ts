import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryWaBusinessStore, validateWaBusinessChannel, type NotificationChannelConfig, type VaultStore } from "@polpo-ai/core";
import { WaGraphClient } from "../notifications/channels/whatsapp-business.js";
import { WaBusinessService, wabizSignature } from "../notifications/whatsapp-business-service.js";
import {
  decryptFlowRequest, decryptFlowResponseForTest, encryptFlowRequestForTest, encryptFlowResponse, flowCategoriesProblem, flowJsonProblem,
  generateFlowKeyPair,
} from "../notifications/whatsapp-business-flows.js";

const APP_SECRET = "app-secret-0123456789";
const PHONE_ID = "1234567890";
const WABA = "9876543210";
const FLOW = "55500011122";
const KEYS = generateFlowKeyPair();
const FLOW_JSON = JSON.stringify({ version: "7.3", screens: [{ id: "BOOK", terminal: true, layout: { type: "SingleColumnLayout", children: [] } }] });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function memoryVault(): VaultStore {
  const entries = new Map<string, any>();
  const k = (o: string, s: string) => `${o}|${s}`;
  return {
    get: async (o: string, s: string) => entries.get(k(o, s)),
    set: async (o: string, s: string, e: any) => { entries.set(k(o, s), e); },
    remove: async (o: string, s: string) => entries.delete(k(o, s)),
    getAllForAgent: async () => ({}),
    patch: async () => [],
  } as unknown as VaultStore;
}

type Call = { method: string; url: string; body?: any; headers: Record<string, string> };

function stub(handlerAnswer?: (body: any) => unknown) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    let body: any = init.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* form-urlencoded */ } }
    else if (body instanceof FormData) body = { form: Object.fromEntries([...body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `<file ${(v as File).name}>`])) };
    calls.push({ method: String(init.method ?? "GET"), url, body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://handler.example.com/")) return handlerAnswer ? json(handlerAnswer(body)) : json({}, 500);
    if (url.startsWith("https://cdn.example.com/")) return new Response(FLOW_JSON, { status: 200 });
    const path = url.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, "");
    if (path === `${WABA}/flows` && init.method === "POST") return json({ id: FLOW, success: true, validation_errors: [] });
    if (path.startsWith(`${WABA}/flows`)) return json({ data: [{ id: FLOW, name: "Prenota", status: "DRAFT", categories: ["APPOINTMENT_BOOKING"], validation_errors: [] }] });
    if (path === `${FLOW}/assets` && init.method === "POST") return json({ success: true, validation_errors: [{ error: "INVALID_PROPERTY", error_type: "FLOW_JSON_ERROR", message: "Property 'x' is not allowed", line_start: 3, column_start: 5 }] });
    if (path === `${FLOW}/assets`) return json({ data: [{ name: "flow.json", asset_type: "FLOW_JSON", download_url: "https://cdn.example.com/flow.json" }] });
    if (path.startsWith(`${FLOW}?fields=preview.invalidate(true)`)) return json({ preview: { preview_url: "https://business.facebook.com/wa/manage/flows/x/preview/?token=new", expires_at: "2027-01-14T00:00:00+0000" } });
    if (path.startsWith(`${FLOW}?fields=`)) return json({ id: FLOW, name: "Prenota", status: "DRAFT", categories: ["APPOINTMENT_BOOKING"], validation_errors: [], json_version: "7.3", preview: { preview_url: "https://business.facebook.com/wa/manage/flows/x/preview/?token=a" } });
    if (path === `${PHONE_ID}/whatsapp_business_encryption` && init.method === "POST") return json({ success: true });
    if (path === `${PHONE_ID}/whatsapp_business_encryption`) return json({ data: [{ business_public_key: KEYS.publicKey, business_public_key_signature_status: "VALID" }] });
    return json({ success: true });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

async function rig(o: { handler?: (body: any) => unknown; flowEndpoints?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wabiz-flows-"));
  dirs.push(dir);
  const vault = memoryVault();
  const g = stub(o.handler);
  const channels: Record<string, NotificationChannelConfig> = {
    shop: { type: "whatsapp-business", phoneNumberId: PHONE_ID, wabaId: WABA, business: { ...(o.flowEndpoints ? { flowEndpoints: o.flowEndpoints } : {}) }, gateway: { enableInbound: true, agent: "support" } },
  };
  const service = new WaBusinessService({
    polpoDir: () => dir, channels: () => channels, store: () => new InMemoryWaBusinessStore(), vault: () => vault,
    emit: () => {}, fetch: g.fetch, now: () => Date.now(), timers: false, publicBase: () => "https://host.ts.net/acme",
  });
  await service.setSecret("shop", "accessToken", "token-0123456789");
  await service.setSecret("shop", "appSecret", APP_SECRET);
  return { service, vault, ...g };
}

/** Meta's side: an encrypted, signed data endpoint request. */
function metaRequest(request: Record<string, unknown>, publicKey = KEYS.publicKey) {
  const { body, aesKey, iv } = encryptFlowRequestForTest(request as any, publicKey);
  const raw = Buffer.from(JSON.stringify(body));
  return { raw, signature: wabizSignature(APP_SECRET, raw), open: (b64: string) => decryptFlowResponseForTest(b64, aesKey, iv) as any };
}

describe("flows' data endpoint encryption", () => {
  it("round-trips Meta's scheme (RSA-OAEP SHA-256 key, AES-GCM payload, flipped IV for the answer)", () => {
    const req = { version: "3.0", action: "data_exchange", screen: "BOOK", data: { day: "lunedì" }, flow_token: "tok-1" };
    const { body, aesKey, iv } = encryptFlowRequestForTest(req, KEYS.publicKey);
    const d = decryptFlowRequest(body, KEYS.privateKey);
    expect(d.request).toEqual(req);
    expect(d.aesKey.equals(aesKey) && d.iv.equals(iv)).toBe(true);
    const out = encryptFlowResponse({ screen: "SUCCESS", data: { ok: 1 } }, d.aesKey, d.iv);
    expect(decryptFlowResponseForTest(out, aesKey, iv)).toEqual({ screen: "SUCCESS", data: { ok: 1 } });
    expect(() => decryptFlowRequest(body, generateFlowKeyPair().privateKey)).toThrow(/AES key/);
    expect(() => decryptFlowRequest({ encrypted_flow_data: "x" }, KEYS.privateKey)).toThrow(/Not a flow request/);
  });

  it("checks Flow JSON and categories before Meta does", () => {
    expect(flowJsonProblem(FLOW_JSON)).toBeUndefined();
    expect(flowJsonProblem("{")).toMatch(/Not JSON/);
    expect(flowJsonProblem({ version: "7.3", screens: [] })).toMatch(/at least one/);
    expect(flowJsonProblem({ version: "7.3", screens: [{ id: "SUCCESS", layout: { type: "SingleColumnLayout", children: [] } }] })).toMatch(/reserved/);
    expect(flowJsonProblem({ version: "7.3", screens: [{ id: "A", layout: { type: "SingleColumnLayout", children: [] } }] })).toMatch(/terminal/);
    expect(flowCategoriesProblem(["SURVEY"])).toBeUndefined();
    expect(flowCategoriesProblem([])).toMatch(/at least one/);
    expect(flowCategoriesProblem(["PARTY"])).toMatch(/PARTY/);
  });

  it("validates flowEndpoints in the channel's configuration", () => {
    const base = { type: "whatsapp-business", phoneNumberId: PHONE_ID, wabaId: WABA };
    expect(validateWaBusinessChannel("shop", { ...base, business: { flowEndpoints: { [FLOW]: "https://handler.example.com/f" } } })).toEqual([]);
    expect(validateWaBusinessChannel("shop", { ...base, business: { flowEndpoints: { abc: "http://x" } } }).join(" ")).toMatch(/not a flow id.*https URL/);
  });
});

describe("flows through Meta's API", () => {
  it("creates, uploads the JSON (multipart), reads, publishes, deprecates, deletes, previews", async () => {
    const { calls, fetch } = stub();
    const c = new WaGraphClient({ phoneNumberId: PHONE_ID, wabaId: WABA, token: async () => "t", fetch });
    expect(await c.createFlow({ name: "Prenota", categories: ["APPOINTMENT_BOOKING"] })).toEqual({ id: FLOW, validationErrors: [] });
    expect(calls[0]).toMatchObject({ method: "POST", body: { name: "Prenota", categories: ["APPOINTMENT_BOOKING"] } });
    const errors = await c.uploadFlowJson(FLOW, FLOW_JSON);
    expect(errors).toEqual([{ error: "INVALID_PROPERTY", message: "Property 'x' is not allowed", line: 3, column: 5 }]);
    expect(calls[1]).toMatchObject({ method: "POST", body: { form: { name: "flow.json", asset_type: "FLOW_JSON", file: "<file flow.json>" } } });
    expect(calls[1]!.url).toMatch(new RegExp(`/${FLOW}/assets$`));
    expect(await c.flowJson(FLOW)).toBe(FLOW_JSON);
    const f = await c.flow(FLOW);
    expect(f).toMatchObject({ id: FLOW, status: "DRAFT", jsonVersion: "7.3", preview: { url: expect.stringContaining("token=a") } });
    await c.publishFlow(FLOW);
    await c.deprecateFlow(FLOW);
    await c.deleteFlow(FLOW);
    expect(calls.slice(-3).map((x) => `${x.method} ${x.url.split("/").slice(-2).join("/")}`)).toEqual([`POST ${FLOW}/publish`, `POST ${FLOW}/deprecate`, `DELETE v23.0/${FLOW}`]);
    expect((await c.refreshFlowPreview(FLOW))?.url).toMatch(/token=new/);
  });

  it("sets up the encryption: the public key to Meta (form-encoded), the private one to the vault", async () => {
    const r = await rig();
    const e = await r.service.setupFlowEncryption("shop");
    const post = r.calls.find((c) => c.method === "POST" && c.url.endsWith("/whatsapp_business_encryption"))!;
    expect(post.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(String(post.body)).get("business_public_key")).toMatch(/BEGIN PUBLIC KEY/);
    expect((await r.vault.get("$channels", "whatsapp-business:shop:flowPrivateKey"))?.credentials?.secret).toMatch(/BEGIN PRIVATE KEY/);
    expect(e).toMatchObject({ privateKeyStored: true, publicKeyAtMeta: true, signatureStatus: "VALID", endpointBase: "https://host.ts.net/acme/api/v1/channels/whatsapp-business/webhooks/shop/flows/" });
  });

  it("creates a flow with this instance as its data endpoint", async () => {
    const r = await rig();
    const out = await r.service.createFlow("shop", { name: "Prenota", categories: ["APPOINTMENT_BOOKING"], flowJson: FLOW_JSON, endpoint: true });
    expect(out.id).toBe(FLOW);
    const upd = r.calls.find((c) => c.method === "POST" && c.url.endsWith(`/${FLOW}`))!;
    expect(upd.body).toEqual({ endpoint_uri: `https://host.ts.net/acme/api/v1/channels/whatsapp-business/webhooks/shop/flows/${FLOW}` });
    await expect(r.service.createFlow("shop", { name: "X", categories: [] })).rejects.toThrow(/categories/);
  });
});

describe("the data endpoint", () => {
  async function ready(o: Parameters<typeof rig>[0] = {}) {
    const r = await rig(o);
    await r.vault.set("$channels", "whatsapp-business:shop:flowPrivateKey", { type: "custom", label: "k", credentials: { secret: KEYS.privateKey } } as any);
    return r;
  }

  it("answers ping, refuses a bad signature (432) and an undecryptable request (421)", async () => {
    const r = await ready();
    const ping = metaRequest({ version: "3.0", action: "ping" });
    const res = await r.service.flowData("shop", FLOW, ping.raw, ping.signature);
    expect(res.status).toBe(200);
    expect(ping.open(res.body)).toEqual({ data: { status: "active" } });
    expect((await r.service.flowData("shop", FLOW, ping.raw, "sha256=00")).status).toBe(432);
    const wrongKey = metaRequest({ version: "3.0", action: "ping" }, generateFlowKeyPair().publicKey);
    expect((await r.service.flowData("shop", FLOW, wrongKey.raw, wrongKey.signature)).status).toBe(421);
    expect((await r.service.flowData("nope", FLOW, ping.raw, ping.signature)).status).toBe(404);
  });

  it("without a handler: INIT opens the first screen, data_exchange completes the flow with the data", async () => {
    const r = await ready();
    await r.service.setFlowJson("shop", FLOW, FLOW_JSON);
    const init = metaRequest({ version: "3.0", action: "INIT", flow_token: "tok-9" });
    expect(init.open((await r.service.flowData("shop", FLOW, init.raw, init.signature)).body)).toEqual({ screen: "BOOK", data: {} });
    const submit = metaRequest({ version: "3.0", action: "data_exchange", screen: "BOOK", data: { people: 4 }, flow_token: "tok-9" });
    expect(submit.open((await r.service.flowData("shop", FLOW, submit.raw, submit.signature)).body))
      .toEqual({ screen: "SUCCESS", data: { extension_message_response: { params: { flow_token: "tok-9", people: 4 } } } });
    const err = metaRequest({ version: "3.0", action: "data_exchange", screen: "BOOK", data: { error: "x", error_message: "boom" }, flow_token: "tok-9" });
    expect(err.open((await r.service.flowData("shop", FLOW, err.raw, err.signature)).body)).toEqual({ data: { acknowledged: true } });
    expect(r.service.accountEvents("shop")[0]).toMatchObject({ field: "flows", summary: expect.stringContaining("boom") });
  });

  it("forwards to the flow's handler, signed, and relays its answer; a failing handler shows an error on the screen", async () => {
    const seen: any[] = [];
    const r = await ready({ flowEndpoints: { [FLOW]: "https://handler.example.com/flow" }, handler: (b) => { seen.push(b); return { screen: "CONFIRM", data: { slots: ["12:00"] } }; } });
    const req = metaRequest({ version: "3.0", action: "data_exchange", screen: "BOOK", data: { day: "mar" }, flow_token: "tok-2" });
    const res = await r.service.flowData("shop", FLOW, req.raw, req.signature);
    expect(req.open(res.body)).toEqual({ screen: "CONFIRM", data: { slots: ["12:00"] } });
    expect(seen[0]).toMatchObject({ channel: "shop", flowId: FLOW, action: "data_exchange", screen: "BOOK", data: { day: "mar" }, flow_token: "tok-2" });
    const fwd = r.calls.find((c) => c.url.startsWith("https://handler.example.com/"))!;
    expect(fwd.headers["x-hub-signature-256"]).toBe(wabizSignature(APP_SECRET, JSON.stringify(fwd.body)));

    const broken = await ready({ flowEndpoints: { [FLOW]: "https://handler.example.com/flow" } });
    const again = metaRequest({ version: "3.0", action: "data_exchange", screen: "BOOK", data: {}, flow_token: "tok-3" });
    expect(again.open((await broken.service.flowData("shop", FLOW, again.raw, again.signature)).body)).toEqual({ screen: "BOOK", data: { error_message: "Something went wrong, please try again." } });
  });
});
