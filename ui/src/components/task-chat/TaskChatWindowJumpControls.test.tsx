// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskChatWindowJumpControls } from "./TaskChatWindowJumpControls";

describe("TaskChatWindowJumpControls", () => {
  let container: HTMLDivElement;
  let root: Root;
  let scrollY = 0;
  const scrollTo = vi.fn((options: ScrollToOptions) => {
    scrollY = options.top ?? scrollY;
    window.dispatchEvent(new Event("scroll"));
  });

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    scrollY = 0;
    scrollTo.mockClear();
    vi.spyOn(window, "scrollY", "get").mockImplementation(() => scrollY);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(600);
    vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(5000);
    vi.stubGlobal("scrollTo", scrollTo);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

  async function scrollWindow(top: number) {
    scrollY = top;
    window.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => undefined);
  }

  it("shows nothing at the bottom of a short scroll", async () => {
    scrollY = 4400; // at bottom
    flushSync(() => root.render(<TaskChatWindowJumpControls enabled />));
    expect(container.querySelector('[data-testid="task-chat-window-jump-controls"]')).toBeNull();
  });

  it("offers top once more than a screen down and latest once away from the bottom", async () => {
    scrollY = 4400;
    flushSync(() => root.render(<TaskChatWindowJumpControls enabled className="absolute bottom-full" />));
    await scrollWindow(2000);
    await vi.waitFor(() => expect(button("Scroll to top")).not.toBeNull());
    expect(button("Scroll to latest")).not.toBeNull();
    await scrollWindow(300);
    await vi.waitFor(() => expect(button("Scroll to top")).toBeNull());
    expect(button("Scroll to latest")).not.toBeNull();
  });

  it("jumps instantly to the top and to the latest", async () => {
    flushSync(() => root.render(<TaskChatWindowJumpControls enabled />));
    await scrollWindow(2000);
    await vi.waitFor(() => expect(button("Scroll to top")).not.toBeNull());
    flushSync(() => button("Scroll to top")!.click());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: "auto" });
    await vi.waitFor(() => expect(button("Scroll to latest")).not.toBeNull());
    flushSync(() => button("Scroll to latest")!.click());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 5000, left: 0, behavior: "auto" });
  });

  it("stays hidden while the conversation is concealed", async () => {
    flushSync(() => root.render(<TaskChatWindowJumpControls enabled={false} />));
    await scrollWindow(2000);
    expect(container.querySelector("button")).toBeNull();
  });
});
