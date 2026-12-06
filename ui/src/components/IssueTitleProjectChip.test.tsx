// @vitest-environment jsdom

import { useState, type ComponentProps, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueTitleProjectChip } from "./IssueTitleProjectChip";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string } & ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

if (!globalThis.PointerEvent) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).PointerEvent = MouseEvent;
}

function act(callback: () => void) {
  flushSync(callback);
}

function createProject(overrides: Partial<Project>): Project {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "project-1",
    name: "Project",
    description: null,
    status: "in_progress",
    color: null,
    icon: null,
    archivedAt: null,
    ...overrides,
  } as Project;
}

const projects = [
  createProject({ id: "project-alpha", urlKey: "alpha", name: "Alpha" }),
  createProject({ id: "project-beta", urlKey: "beta", name: "Beta" }),
];

/** Stands in for the issue query: applies each change the way the update mutation would. */
function Harness({ onChange }: { onChange: (projectId: string | null) => void }) {
  const [projectId, setProjectId] = useState<string | null>(null);
  return (
    <IssueTitleProjectChip
      projectId={projectId}
      project={projects.find((project) => project.id === projectId) ?? null}
      projects={projects}
      onChange={(next) => {
        onChange(next);
        setProjectId(next);
      }}
    />
  );
}

function chip(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
}

function option(name: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === name);
}

describe("IssueTitleProjectChip", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("sets a project from No project and clears it again", () => {
    const onChange = vi.fn();
    act(() => root.render(<Harness onChange={onChange} />));

    expect(chip(container).textContent).toBe("No project");
    expect(chip(container).className).not.toContain("opacity-50");
    expect(container.querySelector('a[aria-label^="Open project"]')).toBeNull();

    act(() => chip(container).click());
    expect(option("No project")).toBeDefined();
    act(() => option("Beta")!.click());

    expect(onChange).toHaveBeenLastCalledWith("project-beta");
    expect(chip(container).getAttribute("aria-label")).toBe("Change project (Beta)");
    expect(container.querySelector('a[aria-label="Filter tasks by project Beta"]')?.getAttribute("href")).toBe("/issues?view=all&projectId=project-beta");
    expect(option("Alpha")).toBeUndefined();
    expect(container.querySelector('a[aria-label="Open project Beta"]')?.getAttribute("href")).toBe("/projects/beta");

    act(() => chip(container).click());
    act(() => option("No project")!.click());

    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(chip(container).textContent).toBe("No project");
    expect(container.querySelector('a[aria-label^="Open project"]')).toBeNull();
  });

  it("does not send an update when the current project is picked again", () => {
    const onChange = vi.fn();
    act(() => root.render(<Harness onChange={onChange} />));
    act(() => chip(container).click());
    act(() => option("No project")!.click());
    expect(onChange).not.toHaveBeenCalled();
  });
  it("allows retrying the same project with subtasks and resets the checkbox on reopen", () => {
    const onChange = vi.fn();
    act(() => root.render(<IssueTitleProjectChip projectId="project-alpha" project={projects[0]!} projects={projects} hasSubtasks onChange={onChange} />));
    act(() => chip(container).click());
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    act(() => checkbox.click());
    act(() => option("Alpha")!.click());
    expect(onChange).toHaveBeenLastCalledWith("project-alpha", true);
    act(() => chip(container).click());
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
  });

});
