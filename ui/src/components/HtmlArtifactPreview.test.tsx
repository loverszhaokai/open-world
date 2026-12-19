// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HtmlArtifactPreview } from "./HtmlArtifactPreview";
import { HTML_PREVIEW_ESCAPE } from "@/lib/html-preview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("HtmlArtifactPreview Esc forwarding (PEN-2709)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let frame: HTMLIFrameElement;
  const artifact = {} as Window;
  const heard = vi.fn();

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<HtmlArtifactPreview html="<p>x</p>" title="t" />));
    frame = container.querySelector("iframe")!;
    Object.defineProperty(frame, "contentWindow", { value: { 0: artifact }, configurable: true });
    window.addEventListener("paperclip:preview-escape", heard);
  });

  afterEach(async () => {
    window.removeEventListener("paperclip:preview-escape", heard);
    heard.mockReset();
    await act(async () => root.unmount());
    container.remove();
  });

  const post = async (source: unknown) => {
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: HTML_PREVIEW_ESCAPE }, source: source as Window }));
    });
  };

  it("does not dispatch when the message source is not the preview frame", async () => {
    frame.focus();
    await post({} as Window);
    expect(heard).not.toHaveBeenCalled();
  });

  it("does not dispatch when the preview frame is not focused", async () => {
    frame.blur();
    await post(artifact);
    expect(heard).not.toHaveBeenCalled();
  });

  it("dispatches when the focused preview frame forwards Esc", async () => {
    frame.focus();
    expect(document.activeElement).toBe(frame);
    await post(artifact);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
