/**
 * Cancelled tasks in the dashboard: the banner on the task page (who, when, why: not a failure),
 * the summary in badges, the retry rule and the status style (its own token, never the failed one).
 */
import { afterEach, describe, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { Task } from "@polpo-ai/react";
import { TaskCancelledBanner } from "../src/components/tasks/task-cancelled";
import { canRetryTask, cancellationSummary, isTerminalTaskStatus } from "../src/lib/task-cancel";
import { taskStatusStyles } from "../src/lib/status-tokens";
import { DASHBOARD_STATUS_GROUPS, dashboardGroupOf } from "../src/lib/dashboard-links";

afterEach(cleanup);

const cancelled = {
  status: "cancelled",
  cancellation: { at: "2026-12-01T10:00:00.000Z", by: "anna@acme.com", reason: "the client changed the brief", cause: "mission_abort", from: "in_progress" },
} as Pick<Task, "status" | "cancellation">;

describe("cancelled tasks", () => {
  test("the banner says who cancelled it and why, and that it is not a failure", () => {
    render(<TaskCancelledBanner task={cancelled} />);
    const banner = screen.getByTestId("task-cancelled-banner");
    expect(banner.textContent).toContain("Cancelled by anna@acme.com");
    expect(banner.textContent).toContain("Its mission was aborted: not a failure.");
    expect(banner.textContent).toContain("the client changed the brief");
    expect(banner.textContent).toContain("Retry runs it again");
  });

  test("no banner for a task that is not cancelled (a retried one keeps its record)", () => {
    render(<TaskCancelledBanner task={{ ...cancelled, status: "pending" }} />);
    expect(screen.queryByTestId("task-cancelled-banner")).toBeNull();
  });

  test("summary, retry rule and terminal statuses", () => {
    expect(cancellationSummary(cancelled)).toBe("Cancelled by anna@acme.com · the client changed the brief");
    expect(cancellationSummary({ status: "cancelled", cancellation: { at: "x", cause: "dependency", from: "pending" } })).toBe("Cancelled · Dependency cancelled");
    expect(cancellationSummary({ status: "failed" })).toBeUndefined();
    expect(canRetryTask({ status: "cancelled" })).toBe(true);
    expect(canRetryTask({ status: "failed" })).toBe(true);
    expect(canRetryTask({ status: "done" })).toBe(false);
    expect(isTerminalTaskStatus("cancelled")).toBe(true);
  });

  test("its own colour token, never the failed one; its own dashboard group", () => {
    expect(taskStatusStyles.cancelled.label).toBe("Cancelled");
    expect(taskStatusStyles.cancelled.css).toBe("var(--status-cancelled)");
    expect(taskStatusStyles.cancelled.color).not.toBe(taskStatusStyles.failed.color);
    expect(DASHBOARD_STATUS_GROUPS.failed).toEqual(["failed"]);
    expect(dashboardGroupOf("cancelled", ["done", "failed", "cancelled"])).toBe("cancelled");
  });
});
