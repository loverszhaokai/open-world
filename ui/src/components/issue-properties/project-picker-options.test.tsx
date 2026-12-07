// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { ProjectPickerOptions } from "./project-picker-options";

let root: Root;
let container: HTMLDivElement;
const onSelect = vi.fn();
const projects = [{ id: "new", name: "New project" }] as Project[];
beforeEach(() => {
  localStorage.clear(); onSelect.mockReset();
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
function render(hasSubtasks: boolean) {
  act(() => root.render(<ProjectPickerOptions projects={projects} selectedProjectId={null} hasSubtasks={hasSubtasks} onSelect={onSelect} />));
}
function select(name: string) {
  act(() => [...container.querySelectorAll("button")].find(button => button.textContent === name)!.click());
}
it("hides the option for leaf tasks", () => {
  render(false); expect(container.querySelector('[type="checkbox"]')).toBeNull();
  select("New project"); expect(onSelect).toHaveBeenCalledWith("new");
});
it("defaults off and includes descendants only when checked", () => {
  render(true);
  const checkbox = container.querySelector<HTMLInputElement>('[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  expect(checkbox.parentElement?.textContent).toBe("Also update subtasks you can access (including nested tasks)");
  select("New project"); expect(onSelect).toHaveBeenLastCalledWith("new");
  act(() => checkbox.click());
  select("New project"); expect(onSelect).toHaveBeenLastCalledWith("new", true);
  select("No project"); expect(onSelect).toHaveBeenLastCalledWith(null, true);
});
