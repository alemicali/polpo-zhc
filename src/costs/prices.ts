/**
 * List prices of models (USD per million tokens) from the model catalog Polpo already ships
 * (pi-ai's, plus custom providers), for the estimated list-price equivalent of subscription runs.
 * Read once, lazily; an unknown model has no estimate.
 */
import type { ListPriceOf, ModelListPrice } from "@polpo-ai/core/costs";

let byId: Map<string, ModelListPrice> | undefined;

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
      // the first (cheapest catalog order is irrelevant: same model, same list price) wins
      if (!map.has(id)) map.set(id, { inputPerM: input, outputPerM: output });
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
