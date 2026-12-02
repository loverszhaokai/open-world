// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueAssigneeInlinePicker } from "./IssueAssigneeInlinePicker";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act(callback: () => void) {
  flushSync(callback);
}

const agents = [
  { id: "agent-alpha", name: "Alpha Agent" },
  { id: "agent-beta", name: "Beta Agent" },
];

describe("IssueAssigneeInlinePicker", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(issue: { assigneeAgentId: string | null; assigneeUserId: string | null }, onAssign = vi.fn(), onRowClick = vi.fn()) {
    act(() => {
      root.render(
        <a href="/issues/PAP-1" onClick={onRowClick}>
          <IssueAssigneeInlinePicker issue={issue} agents={agents} currentUserId="user-1" onAssign={onAssign} />
        </a>,
      );
    });
    return { onAssign, onRowClick, trigger: container.querySelector<HTMLButtonElement>('button[aria-label="Change responsible"]')! };
  }

  function option(label: string) {
    return Array.from(document.body.querySelectorAll<HTMLButtonElement>("[data-radix-popper-content-wrapper] button"))
      .find((button) => button.textContent?.trim() === label);
  }

  it("opens the picker without following the row link", async () => {
    const { trigger, onRowClick } = render({ assigneeAgentId: "agent-alpha", assigneeUserId: null });
    expect(trigger.textContent).toContain("Alpha Agent");

    const followed = trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(followed).toBe(false);
    expect(onRowClick).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(option("Beta Agent")).toBeDefined());
  });

  it("assigns the chosen agent and closes", async () => {
    const { trigger, onAssign, onRowClick } = render({ assigneeAgentId: "agent-alpha", assigneeUserId: null });
    act(() => trigger.click());
    await vi.waitFor(() => expect(option("Beta Agent")).toBeDefined());

    act(() => option("Beta Agent")!.click());

    expect(onAssign).toHaveBeenCalledWith("agent-beta", null);
    expect(onRowClick).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(option("Beta Agent")).toBeUndefined());
  });

  it("shows the dashed Assignee placeholder and supports Me / No responsible", async () => {
    const { trigger, onAssign } = render({ assigneeAgentId: null, assigneeUserId: null });
    expect(trigger.textContent).toBe("Assignee");
    expect(trigger.querySelector(".border-dashed")).not.toBeNull();

    act(() => trigger.click());
    await vi.waitFor(() => expect(option("Me")).toBeDefined());
    act(() => option("Me")!.click());
    expect(onAssign).toHaveBeenLastCalledWith(null, "user-1");

    act(() => trigger.click());
    await vi.waitFor(() => expect(option("No responsible")).toBeDefined());
    act(() => option("No responsible")!.click());
    expect(onAssign).toHaveBeenLastCalledWith(null, null);
  });

  it("filters agents by search", async () => {
    const { trigger } = render({ assigneeAgentId: null, assigneeUserId: null });
    act(() => trigger.click());
    const input = await vi.waitFor(() => {
      const element = document.body.querySelector<HTMLInputElement>('input[placeholder="Search responsible..."]');
      expect(element).not.toBeNull();
      return element!;
    });
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "beta");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(option("Beta Agent")).toBeDefined();
      expect(option("Alpha Agent")).toBeUndefined();
    });
  });
});
