import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProviderOptionsField } from "../src/components/shared/provider-options-field";
import { parseProviderOptionsText } from "../src/lib/provider-options";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

function type(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}

test("parseProviderOptionsText: an object, nothing, or why not", () => {
  expect(parseProviderOptionsText('{ "gateway": { "only": ["moonshotai"] } }')).toEqual({ value: { gateway: { only: ["moonshotai"] } } });
  expect(parseProviderOptionsText("")).toEqual({});
  expect(parseProviderOptionsText("{}")).toEqual({});
  expect(parseProviderOptionsText("{nope").error).toMatch(/Not valid JSON/);
  expect(parseProviderOptionsText('["moonshotai"]').error).toMatch(/JSON object/);
  expect(parseProviderOptionsText(JSON.stringify({ x: "a".repeat(5000) })).error).toMatch(/4 KB/);
});

test("the JSON textarea sends objects, keeps invalid text with an error, clears with nothing", () => {
  const onChange = vi.fn();
  act(() => root.render(<ProviderOptionsField value={{ gateway: { order: ["baseten"] } }} onChange={onChange} testId="po" />));
  const ta = container.querySelector<HTMLTextAreaElement>('[data-testid="po"]')!;
  expect(JSON.parse(ta.value)).toEqual({ gateway: { order: ["baseten"] } });
  type(ta, '{ "gateway": { "only": ["moonshotai"] }');
  expect(onChange).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/Not valid JSON/);
  type(ta, '{ "gateway": { "only": ["moonshotai"] } }');
  expect(onChange).toHaveBeenLastCalledWith({ gateway: { only: ["moonshotai"] } });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  type(ta, "");
  expect(onChange).toHaveBeenLastCalledWith(undefined);
});
