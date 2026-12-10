// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { useLayoutEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { FoldCurtain } from "@/components/FoldCurtain";
import { TaskChatBubble } from "./TaskChatBubble";
import { TaskChatExpansionState, TaskChatHistorySettled } from "./expansion-state";
import { TaskChatScrollNavigation, useTaskChatEntryExpansion } from "./scroll-navigation";
import type { TaskChatMessageItem } from "./task-chat-model";

const LONG_TEXT = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of the full reply.`).join("\n\n");

describe("TaskChatBubble long reply fold", () => {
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

  it("folds a finished long agent reply to about 12 lines and keeps the full text in the DOM", () => {
    render({});
    expect(toggle()?.textContent).toContain("Show more");
    expect(clip()?.style.maxHeight).toBe("240px");
    // Collapsed text stays in the DOM, so selection and copy still get the whole reply.
    expect(container.textContent).toContain("Line 40 of the full reply.");
    flushSync(() => toggle()!.click());
    expect(toggle()?.textContent).toContain("Show less");
    expect(clip()?.style.maxHeight).toBe("800px");
  });

  it("never folds a reply while it streams, nor after it finishes streaming", () => {
    render({ streaming: true });
    expect(toggle()).toBeUndefined();
    expect(clip()?.style.maxHeight).toBe("");
    render({ streaming: false });
    expect(toggle()?.textContent).toContain("Show less");
    expect(clip()?.style.maxHeight).not.toBe("240px");
  });

  it("opens replies that arrive after the history reveal expanded", () => {
    render({}, { settled: true });
    expect(toggle()?.textContent).toContain("Show less");
  });

  it("remembers the reader's choice across a remount", () => {
    const memory = new Map<string, boolean>();
    render({}, { memory });
    flushSync(() => toggle()!.click());
    flushSync(() => root.unmount());
    root = createRoot(container);
    render({}, { memory });
    expect(toggle()?.textContent).toContain("Show less");
  });

  it("brings a reply that opened expanded back expanded, even once it mounts as history", () => {
    // Arrived live (after the reveal), so it opened expanded; Back remounts it
    // with the history, where it would otherwise start folded.
    const memory = new Map<string, boolean>();
    render({}, { settled: true, memory });
    flushSync(() => root.unmount());
    root = createRoot(container);
    render({}, { settled: false, memory });
    expect(toggle()?.textContent).toContain("Show less");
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

describe("FoldCurtain collapseBeforeMeasure", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  // Child layout effects run before the curtain measures and before any parent
  // (e.g. a scroll owner restoring Back's position) reads the layout.
  function FirstLayout({ onLayout }: { onLayout: (maxHeight: string) => void }) {
    const ref = useRef<HTMLSpanElement>(null);
    useLayoutEffect(() => onLayout(ref.current!.parentElement!.style.maxHeight), [onLayout]);
    return <span ref={ref}>{LONG_TEXT}</span>;
  }

  it.each([
    [true, "240px"],
    [false, ""],
  ])("with collapseBeforeMeasure=%s the first layout is clipped to %j", (collapseBeforeMeasure, expected) => {
    let first: string | null = null;
    flushSync(() =>
      root.render(
        <FoldCurtain collapsedHeight={240} collapseBeforeMeasure={collapseBeforeMeasure}>
          <FirstLayout onLayout={(maxHeight) => { first ??= maxHeight; }} />
        </FoldCurtain>,
      ),
    );
    expect(first).toBe(expected);
  });

  it("does not pre-clip a body that starts expanded or disabled", () => {
    const seen: string[] = [];
    const onLayout = (maxHeight: string) => { seen.push(maxHeight); };
    flushSync(() =>
      root.render(
        <>
          <FoldCurtain collapsedHeight={240} collapseBeforeMeasure expanded><FirstLayout onLayout={onLayout} /></FoldCurtain>
          <FoldCurtain collapsedHeight={240} collapseBeforeMeasure disabled><FirstLayout onLayout={onLayout} /></FoldCurtain>
        </>,
      ),
    );
    expect(seen).toEqual(["", ""]);
  });
});

describe("useTaskChatEntryExpansion", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  function Probe({ onMemory }: { onMemory: (memory: Map<string, boolean>) => void }) {
    onMemory(useTaskChatEntryExpansion());
    return null;
  }

  function mount(key: string, restore: boolean, mountKey: number) {
    let memory: Map<string, boolean> | null = null;
    flushSync(() =>
      root.render(
        <TaskChatScrollNavigation.Provider value={{ key, hash: "", restore }}>
          <Probe key={mountKey} onMemory={(next) => { memory = next; }} />
        </TaskChatScrollNavigation.Provider>,
      ),
    );
    return memory!;
  }

  it("restores an entry's expansions on Back and starts a new entry from the current ones", () => {
    const first = mount("expansion-entry-a", false, 1);
    first.set("reply-fold:1", true);
    // Leave and come Back to the same entry: same expansions.
    flushSync(() => root.render(null));
    expect(mount("expansion-entry-a", true, 2)).toBe(first);
    // A new visit to the task (PUSH) starts fresh.
    flushSync(() => root.render(null));
    expect(mount("expansion-entry-b", false, 3).size).toBe(0);
    // A new entry within the same mount (e.g. a #comment link) keeps what is on screen.
    const before = mount("expansion-entry-c", false, 4);
    before.set("reply-fold:2", true);
    const after = mount("expansion-entry-d", false, 4);
    expect(after).not.toBe(before);
    expect(after.get("reply-fold:2")).toBe(true);
  });
});
