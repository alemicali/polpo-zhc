/**
 * List prices of models (USD per million tokens) from the model catalog Polpo already ships
 * (pi-ai's, plus custom providers): the estimated list-price equivalent of subscription runs, and
 * the price of harness runs through a gateway that reports no cost (harness-engine.ts).
 * Read once, lazily; an unknown model has no price.
 */
import type { ListPriceOf, ModelListPrice } from "@polpo-ai/core/costs";
import type { GatewayModelPrice } from "@polpo-ai/core/harnesses";

let byId: Map<string, ModelListPrice> | undefined;

const positive = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

async function catalog(): Promise<Map<string, ModelListPrice>> {
  if (byId) return byId;
  const map = new Map<string, ModelListPrice>();
  try {
    const { listModels } = await import("../llm/pi-client.js");
    for (const m of listModels()) {
      const input = Number(m.cost?.input) || 0;
      const output = Number(m.cost?.output) || 0;
      if (!(input > 0 || output > 0)) continue;
      const id = m.id.toLowerCase();
      const cacheRead = positive(m.cost?.cacheRead);
      const cacheWrite = positive(m.cost?.cacheWrite);
      // the first (cheapest catalog order is irrelevant: same model, same list price) wins
      if (!map.has(id)) map.set(id, { inputPerM: input, outputPerM: output, ...(cacheRead ? { cacheReadPerM: cacheRead } : {}), ...(cacheWrite ? { cacheWritePerM: cacheWrite } : {}) });
    }
  } catch { /* no catalog: no estimates */ }
  byId = map;
  return map;
}

/** A lookup on the loaded catalog: exact id, then without a provider prefix ("anthropic/…", "openai:…"), then the longest id it starts with. */
export function priceLookup(map: Map<string, ModelListPrice>): ListPriceOf {
  return (model) => {
    if (!model) return undefined;
    const id = model.toLowerCase().trim();
    const bare = id.replace(/^[a-z0-9-]+[:/]/, "");
    const hit = map.get(id) ?? map.get(bare);
    if (hit) return hit;
    let best: [string, ModelListPrice] | undefined;
    for (const [k, v] of map) if (bare.startsWith(k) && (!best || k.length > best[0].length)) best = [k, v];
    return best?.[1];
  };
}

/** The instance's list-price lookup (loads the catalog on first use). */
export async function listPriceOf(): Promise<ListPriceOf> {
  return priceLookup(await catalog());
}

/**
 * A model's price for a harness run through a gateway: the gateway's own price for it
 * (settings gateway.pricing.models, by the gateway's model id) over the model catalog's.
 * `model` may carry OpenCode's provider prefix ("polpo-gateway/@cf/zai-org/glm-5.3").
 */
export async function gatewayModelPriceOf(model: string | undefined, prices: Record<string, GatewayModelPrice> | undefined): Promise<ModelListPrice | undefined> {
  if (!model) return undefined;
  if (prices && Object.keys(prices).length) {
    const own = new Map(Object.entries(prices).map(([k, v]) => [k.toLowerCase().trim(), v as ModelListPrice]));
    const id = model.toLowerCase().trim();
    const hit = own.get(id) ?? own.get(id.replace(/^[a-z0-9-]+[:/]/, ""));
    if (hit) return hit;
  }
  return (await listPriceOf())(model);
}
