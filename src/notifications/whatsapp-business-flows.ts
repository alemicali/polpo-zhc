/**
 * WhatsApp Flows: Meta's encrypted data endpoint and Flow JSON checks.
 *
 * The data endpoint (data_exchange, INIT, BACK, ping, error notifications) receives
 * { encrypted_flow_data, encrypted_aes_key, initial_vector }: the AES-128 key is encrypted with the
 * business's RSA public key (RSA-OAEP, SHA-256), the payload with AES-GCM (16-byte tag appended).
 * The answer is the response JSON encrypted with the same key and the IV with every bit flipped,
 * base64, as text/plain. 421 makes WhatsApp fetch the public key again; 427 ends the flow token.
 */
import { constants, createCipheriv, createDecipheriv, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";

export const WA_FLOW_CATEGORIES = [
  "SIGN_UP", "SIGN_IN", "APPOINTMENT_BOOKING", "LEAD_GENERATION", "CONTACT_US", "CUSTOMER_SUPPORT", "SURVEY", "OTHER",
] as const;
export type WaFlowCategory = (typeof WA_FLOW_CATEGORIES)[number];

/** The Flow JSON version Meta recommends for new flows. */
export const WA_FLOW_JSON_VERSION = "7.3";

export interface WaFlowRequest {
  version?: string;
  action: "ping" | "INIT" | "data_exchange" | "BACK" | string;
  screen?: string;
  data?: Record<string, unknown>;
  flow_token?: string;
  flow_token_signature?: string;
}

export class WaFlowCryptoError extends Error {
  constructor(message: string) { super(message); this.name = "WaFlowCryptoError"; }
}

/** A fresh 2048-bit RSA key pair (PEM): the public key goes to Meta, the private one to the vault. */
export function generateFlowKeyPair(): { publicKey: string; privateKey: string } {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

/** Decrypt a data endpoint request; the key and IV are needed to encrypt the answer. */
export function decryptFlowRequest(body: unknown, privateKeyPem: string): { request: WaFlowRequest; aesKey: Buffer; iv: Buffer } {
  const b = (body ?? {}) as Record<string, unknown>;
  const flow = typeof b.encrypted_flow_data === "string" ? b.encrypted_flow_data : "";
  const key = typeof b.encrypted_aes_key === "string" ? b.encrypted_aes_key : "";
  const ivB64 = typeof b.initial_vector === "string" ? b.initial_vector : "";
  if (!flow || !key || !ivB64) throw new WaFlowCryptoError("Not a flow request (encrypted_flow_data, encrypted_aes_key, initial_vector)");
  let aesKey: Buffer;
  try {
    aesKey = privateDecrypt({ key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(key, "base64"));
  } catch {
    throw new WaFlowCryptoError("The AES key cannot be decrypted with this private key");
  }
  const iv = Buffer.from(ivB64, "base64");
  const data = Buffer.from(flow, "base64");
  if (data.length < 17) throw new WaFlowCryptoError("The payload is too short");
  const tag = data.subarray(data.length - 16);
  const cipherText = data.subarray(0, data.length - 16);
  try {
    const d = createDecipheriv(`aes-${aesKey.length * 8}-gcm` as "aes-128-gcm", aesKey, iv);
    d.setAuthTag(tag);
    const plain = Buffer.concat([d.update(cipherText), d.final()]).toString("utf8");
    return { request: JSON.parse(plain) as WaFlowRequest, aesKey, iv };
  } catch {
    throw new WaFlowCryptoError("The payload cannot be decrypted");
  }
}

/** Encrypt the answer: same key, every bit of the IV flipped, the tag appended, base64. */
export function encryptFlowResponse(response: unknown, aesKey: Buffer, iv: Buffer): string {
  const flipped = Buffer.from(iv.map((b) => b ^ 0xff));
  const c = createCipheriv(`aes-${aesKey.length * 8}-gcm` as "aes-128-gcm", aesKey, flipped);
  const out = Buffer.concat([c.update(JSON.stringify(response), "utf8"), c.final(), c.getAuthTag()]);
  return out.toString("base64");
}

/** The same encryption, for tests and for a client building a request (Meta's side). */
export function encryptFlowRequestForTest(request: WaFlowRequest, publicKeyPem: string): { body: Record<string, string>; aesKey: Buffer; iv: Buffer } {
  const aesKey = randomBytes(16);
  const iv = randomBytes(16);
  const c = createCipheriv("aes-128-gcm", aesKey, iv);
  const data = Buffer.concat([c.update(JSON.stringify(request), "utf8"), c.final(), c.getAuthTag()]);
  const key = publicEncrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey);
  return { body: { encrypted_flow_data: data.toString("base64"), encrypted_aes_key: key.toString("base64"), initial_vector: iv.toString("base64") }, aesKey, iv };
}

export function decryptFlowResponseForTest(b64: string, aesKey: Buffer, iv: Buffer): unknown {
  const data = Buffer.from(b64, "base64");
  const flipped = Buffer.from(iv.map((b) => b ^ 0xff));
  const d = createDecipheriv("aes-128-gcm", aesKey, flipped);
  d.setAuthTag(data.subarray(data.length - 16));
  return JSON.parse(Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString("utf8"));
}

/** What is plainly wrong with a Flow JSON before Meta validates it (Meta's validation_errors say the rest). */
export function flowJsonProblem(json: string | Record<string, unknown>): string | undefined {
  let f: Record<string, any>;
  try { f = typeof json === "string" ? JSON.parse(json) : json; } catch (e) { return `Not JSON: ${(e as Error).message}`; }
  if (!f || typeof f !== "object" || Array.isArray(f)) return "The Flow JSON is an object";
  if (typeof f.version !== "string" || !/^\d+\.\d+$/.test(f.version)) return `version: like "${WA_FLOW_JSON_VERSION}"`;
  if (!Array.isArray(f.screens) || !f.screens.length) return "screens: at least one";
  const ids = new Set<string>();
  for (const [i, s] of (f.screens as any[]).entries()) {
    if (!s || typeof s.id !== "string" || !/^[A-Za-z_]+$/.test(s.id)) return `screens[${i}].id: letters and underscores`;
    if (s.id === "SUCCESS") return `screens[${i}].id: SUCCESS is reserved`;
    if (ids.has(s.id)) return `screens[${i}].id: "${s.id}" twice`;
    ids.add(s.id);
    if (!s.layout || s.layout.type !== "SingleColumnLayout" || !Array.isArray(s.layout.children)) return `screens[${i}].layout: { type: "SingleColumnLayout", children: [...] }`;
  }
  if (!(f.screens as any[]).some((s) => s.terminal === true)) return "At least one screen must be terminal (terminal: true, with a Footer)";
  return undefined;
}

/** Categories as Meta accepts them. */
export function flowCategoriesProblem(c: unknown): string | undefined {
  if (!Array.isArray(c) || !c.length) return `categories: at least one of ${WA_FLOW_CATEGORIES.join(", ")}`;
  const bad = c.filter((x) => !(WA_FLOW_CATEGORIES as readonly string[]).includes(String(x)));
  return bad.length ? `categories: ${bad.join(", ")} not one of ${WA_FLOW_CATEGORIES.join(", ")}` : undefined;
}
