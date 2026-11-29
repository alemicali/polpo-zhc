/**
 * The computer image card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_computer_image_show — the computer images, or one image with its layers (why each item is
 * there), versions and production's build per provider, with a Build button
 * (polpo_computer_image_build). Its UI calls the same tool to refresh and to switch view.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import {
  buildComputerImageDetailCard, buildComputerImageListCard, computerImageCardText, type ComputerImageCard, type ComputerImageDetailInput, type ComputerImageListCard,
} from "../mcp-computer-image-card.js";
import { COMPUTER_IMAGE_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, enc, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const COMPUTER_IMAGE_CARD_URI = "ui://polpo/computer-image-card.html";
let seq = 0;
const key = () => ({ createdAt: Date.now(), seq: ++seq });

type Loaded = { ok: true; card: ComputerImageCard } | { ok: false; error: string };

export async function loadComputerImageCard(deps: McpDeps, args: { id?: string }): Promise<Loaded> {
  const list = unwrap(await deps.api("GET", "/api/v1/computer-images"));
  if (!list.ok) return { ok: false, error: list.error };
  const { images, targets } = list.data as { images: ComputerImageListCard["images"]; targets: ComputerImageDetailInput["targets"] };
  let card: ComputerImageCard;
  if (args.id) {
    const one = unwrap(await deps.api("GET", `/api/v1/computer-images/${enc(args.id)}`));
    if (!one.ok) return { ok: false, error: one.status === 404 ? `There is no computer image "${args.id}" (polpo_computer_images_list).` : one.error };
    card = buildComputerImageDetailCard({ image: one.data as ComputerImageDetailInput["image"], targets, key: key(), link: dashboardLink(deps, `/computers/images/${enc(args.id)}`) });
  } else {
    card = buildComputerImageListCard({ images, targets, key: key(), link: dashboardLink(deps, "/computers/images") });
  }
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.enum(["computer-images", "computer-image"]).optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  generatedAt: z.string().optional(),
  images: z.array(looseObject).optional().describe("list view: each image with production, draft changes and production's builds"),
  targets: z.array(looseObject).optional().describe("list view: the providers this instance can build on"),
  image: looseObject.optional().describe("image view: what it is for, production, the draft's changes, the layers with why each item is there"),
  versions: z.array(looseObject).optional().describe("image view: the versions, newest first"),
  builds: z.array(looseObject).optional().describe("image view: production's build per provider (none, queued, building, ready, failed)"),
  link: z.string().optional().describe("the dashboard page"),
}).passthrough();

export function registerComputerImageCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("computers", READ, ["polpo_computer_image_show"]);

  registerAppResource(card, "Computer image card", COMPUTER_IMAGE_CARD_URI, {
    description: "The computer images (ready-made, versioned machine images), or one image with its layers, versions and builds per provider.",
  }, async () => ({
    contents: [{
      uri: COMPUTER_IMAGE_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: COMPUTER_IMAGE_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_computer_image_show", {
    title: "Show computer images",
    description: "Show computer images as a card: every image with what it is for, production version, draft changes and production's builds; with id, that "
      + "image with its packages and steps (why each one is there), the draft's changes, its versions and production's build on each provider "
      + "(Daytona v2, Daytona v0, E2B) with a Build button. Use it when the person asks what an image contains or whether it is ready on a provider.",
    inputSchema: { id: z.string().optional().describe("An image id (polpo_computer_images_list): that image") },
    annotations: { title: "Show computer images", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: COMPUTER_IMAGE_CARD_URI } },
  }, async (args) => {
    const r = await loadComputerImageCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: computerImageCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
