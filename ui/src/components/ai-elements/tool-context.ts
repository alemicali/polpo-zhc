import { createContext, useContext } from "react";
import type { BrowserContext } from "./tool-kinds";

/**
 * The page each browser call happened on and the element a ref named, computed once per message
 * (AssistantSegments) so a click reads "Clicked «Accedi»" and a screenshot shows its site.
 */
export const ToolBrowserContext = createContext<Map<string, BrowserContext> | null>(null);

export function useToolBrowserContext(toolId: string): BrowserContext | undefined {
  return useContext(ToolBrowserContext)?.get(toolId);
}
