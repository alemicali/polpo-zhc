import type { MiddlewareHandler } from "hono";

/**
 * Known error class for API errors with specific HTTP status codes.
 */
export class ApiHttpError extends Error {
  constructor(
    message: string,
    public code: string,
    public status: number = 400,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }
}

/**
 * Global error handling middleware.
 * Catches thrown errors and maps to ApiError responses.
 */
export function errorMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    try {
      await next();
    } catch (err: unknown) {
      if (err instanceof ApiHttpError) {
        return c.json(
          { ok: false, error: err.message, code: err.code },
          err.status as 400,
        );
      }

      // a task's tool scope asking for more than its agent has (src/core/task-tool-scope.ts)
      if (err instanceof Error && err.name === "TaskToolScopeError") {
        const missingGrants = (err as { missingGrants?: unknown[] }).missingGrants ?? [];
        return c.json({ ok: false, error: err.message, code: "INVALID_TOOL_SCOPE", ...(missingGrants.length ? { missingGrants } : {}) }, 400);
      }

      // a task's engine override its agent's engine does not accept (@polpo-ai/core task-engine-override)
      if (err instanceof Error && err.name === "TaskEngineOverrideError") {
        return c.json({ ok: false, error: err.message, code: "INVALID_ENGINE_OVERRIDE" }, 400);
      }

      const message = err instanceof Error ? err.message : String(err);

      // Map known error patterns to status codes
      if (message.includes("not found") || message.includes("Not found")) {
        return c.json(
          { ok: false, error: message, code: "NOT_FOUND" },
          404,
        );
      }

      if (message.includes("Cannot") && (message.includes("state") || message.includes("status"))) {
        return c.json(
          { ok: false, error: message, code: "INVALID_STATE" },
          409,
        );
      }

      if (message.includes("already exists") || message.includes("already active")) {
        return c.json(
          { ok: false, error: message, code: "CONFLICT" },
          409,
        );
      }

      // Never leak internal error details to clients
      console.error("[polpo] Internal server error:", message);
      return c.json(
        { ok: false, error: "Internal server error", code: "INTERNAL_ERROR" },
        500,
      );
    }
  };
}
