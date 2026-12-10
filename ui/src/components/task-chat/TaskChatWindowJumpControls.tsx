import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";

const PIN_THRESHOLD_PX = 48;

function readWindowScroll() {
  const el = document.scrollingElement ?? document.documentElement;
  const distanceFromBottom = el.scrollHeight - window.scrollY - window.innerHeight;
  return {
    showTop: window.scrollY > window.innerHeight,
    showLatest: distanceFromBottom > PIN_THRESHOLD_PX,
  };
}

/**
 * Mobile counterpart of TaskMessageScroller's scroll-to-latest pill plus a
 * back-to-top button. The mobile thread scrolls the window (see
 * useWindowAutoFollow), so these track window scroll. The parent places them
 * just above the composer dock, clear of the input and the bottom nav.
 *
 * Both jumps are instant: the distance is long, and an in-flight smooth
 * scroll would be cut short by auto-follow's anchor compensation. Scrolling up
 * already drops auto-follow in useWindowAutoFollow, so new output cannot pull
 * the reader back down after "top".
 */
export function TaskChatWindowJumpControls({ enabled, className }: { enabled: boolean; className?: string }) {
  const [state, setState] = useState({ showTop: false, showLatest: false });

  useEffect(() => {
    if (!enabled) {
      setState({ showTop: false, showLatest: false });
      return;
    }
    const update = () => {
      const next = readWindowScroll();
      setState((previous) =>
        previous.showTop === next.showTop && previous.showLatest === next.showLatest ? previous : next,
      );
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [enabled]);

  if (!enabled || (!state.showTop && !state.showLatest)) return null;
  const buttonClassName =
    "flex size-9 items-center justify-center rounded-full border border-border bg-background shadow-sm hover:bg-muted";
  return (
    <div
      className={cn("pointer-events-none flex flex-col items-center gap-2", className)}
      data-testid="task-chat-window-jump-controls"
    >
      {state.showTop ? (
        <button
          type="button"
          aria-label="Scroll to top"
          className={cn("pointer-events-auto", buttonClassName)}
          onClick={() => window.scrollTo({ top: 0, left: 0, behavior: "auto" })}
        >
          <ArrowUp className="h-4 w-4" />
        </button>
      ) : null}
      {state.showLatest ? (
        <button
          type="button"
          aria-label="Scroll to latest"
          className={cn("pointer-events-auto", buttonClassName)}
          onClick={() => {
            const el = document.scrollingElement ?? document.documentElement;
            window.scrollTo({ top: el.scrollHeight, left: 0, behavior: "auto" });
          }}
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );
}
