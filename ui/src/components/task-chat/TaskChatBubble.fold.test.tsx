// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { FoldCurtain } from "@/components/FoldCurtain";
import { TaskChatBubble } from "./TaskChatBubble";
import { TaskChatExpansionState, TaskChatHistorySettled } from "./expansion-state";
import type { TaskChatMessageItem } from "./task-chat-model";

const LONG_TEXT = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of the full reply.`).join("\n\n");

describe("TaskChatBubble full replies", () => {
  let container: HTMLDivElement;
  let root: Root;
  const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    // jsdom has no layout: every element reports a 12+ line natural height.
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 800 });
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    if (scrollHeightDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDescriptor);
    else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  });

  function render(
    item: Partial<TaskChatMessageItem>,
    { settled = false, memory = new Map<string, boolean>() }: { settled?: boolean; memory?: Map<string, boolean> } = {},
  ) {
    const message: TaskChatMessageItem = { id: "reply-1", kind: "message", author: "agent", text: LONG_TEXT, ...item };
    flushSync(() =>
      root.render(
        <ThemeProvider>
          <TaskChatExpansionState.Provider value={memory}>
            <TaskChatHistorySettled.Provider value={{ current: settled }}>
              <TaskChatBubble item={message} />
            </TaskChatHistorySettled.Provider>
          </TaskChatExpansionState.Provider>
        </ThemeProvider>,
      ),
    );
  }

  const toggle = () =>
    Array.from(container.querySelectorAll("button")).find((button) => /Show (more|less)/.test(button.textContent ?? ""));
  const clip = () => container.querySelector<HTMLElement>(".fold-curtain__content");

  it("shows the complete historical reply without a fold or toggle", () => {
    render({});
    expect(toggle()).toBeUndefined();
    expect(clip()).toBeNull();
    expect(container.textContent).toContain("Line 40 of the full reply.");
  });

  it("keeps streaming and completed replies fully visible", () => {
    render({ streaming: true });
    expect(toggle()).toBeUndefined();
    expect(clip()).toBeNull();
    render({ streaming: false });
    expect(toggle()).toBeUndefined();
    expect(clip()).toBeNull();
    expect(container.textContent).toContain("Line 40 of the full reply.");
  });

  it("shows new replies fully after the history reveal", () => {
    render({}, { settled: true });
    expect(toggle()).toBeUndefined();
    expect(clip()).toBeNull();
  });

  it("ignores an old collapsed preference across a remount", () => {
    const memory = new Map([["reply-fold:reply-1", false]]);
    render({}, { memory });
    flushSync(() => root.unmount());
    root = createRoot(container);
    render({}, { memory });
    expect(toggle()).toBeUndefined();
    expect(clip()).toBeNull();
    expect(container.textContent).toContain("Line 40 of the full reply.");
  });

  it("does not fold human messages", () => {
    render({ author: "human", isCurrentUser: true });
    expect(toggle()).toBeUndefined();
  });
});

describe("FoldCurtain keepPositionOnCollapse", () => {
  let container: HTMLDivElement;
  let root: Root;
  const rectDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getBoundingClientRect");
  const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    if (rectDescriptor) Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", rectDescriptor);
    if (scrollHeightDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDescriptor);
    else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  });

  it("scrolls the nearest scroller so the toggle stays where it was clicked", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    container.appendChild(scroller);
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 3000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    let scrollTop = 1000;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
    let scrollEvents = 0;
    scroller.addEventListener("scroll", () => { scrollEvents += 1; });
    root = createRoot(scroller);

    let expanded = true;
    // The toggle sits under the content: expanded it is at 700px, collapsed at 140px.
    Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: HTMLElement) {
        const top = this.classList.contains("fold-curtain__toggle") ? (expanded ? 700 : 140) : 0;
        return { top, bottom: top + 28, left: 0, right: 0, width: 0, height: 28, x: 0, y: top, toJSON() {} };
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 800 });
    const renderCurtain = () =>
      flushSync(() =>
        root.render(
          <FoldCurtain collapsedHeight={240} expanded={expanded} onExpandedChange={(next) => { expanded = next; renderCurtain(); }} keepPositionOnCollapse>
            <p>{LONG_TEXT}</p>
          </FoldCurtain>,
        ),
      );
    renderCurtain();
    const less = Array.from(scroller.querySelectorAll("button")).find((b) => b.textContent?.includes("Show less"))!;
    flushSync(() => less.click());
    expect(expanded).toBe(false);
    // 140 - 700 = -560: the scroller moves up by the height the toggle lost.
    expect(scrollTop).toBe(440);
    expect(scrollEvents).toBeGreaterThan(0);
  });
});
