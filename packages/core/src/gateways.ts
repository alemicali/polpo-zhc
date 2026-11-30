/**
 * Compatibility shim: the hosted AI gateways (decisions, images) moved to hosted-gateways.ts so the
 * name "gateway" is free for the model gateways of engine profiles (model-gateways.ts).
 */
export * from "./hosted-gateways.js";
