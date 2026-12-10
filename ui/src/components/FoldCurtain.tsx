import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface FoldCurtainProps {
  children: ReactNode;
  /** Max height (px) when collapsed. Defaults to 420 (desktop) / 320 (< 640px viewport). */
  collapsedHeight?: number;
  /** Only curtain when natural height ≥ collapsedHeight + this buffer. */
  activationBuffer?: number;
  moreLabel?: string;
  lessLabel?: string;
  className?: string;
  contentClassName?: string;
  /** Extra classes for the Show more/less button (e.g. contrast lift on a colored bubble). */
  toggleClassName?: string;
  /** Controlled expansion; pair with onExpandedChange. Uncontrolled when omitted. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Render the content unclipped and without a toggle (e.g. while it is still streaming). */
  disabled?: boolean;
  /**
   * Collapsing a long body moves its toggle far up. Keep the toggle where the
   * reader clicked it by compensating the nearest scroll container (or window).
   */
  keepPositionOnCollapse?: boolean;
  /**
   * Clip to the collapsed height from the first render instead of after the
   * first measurement. Otherwise a long body mounts at full height and shrinks
   * one commit later, after a parent may already have restored a scroll
   * position against the taller layout (e.g. Back to a long thread).
   */
  collapseBeforeMeasure?: boolean;
}

function scrollParentOf(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return null;
}

const MOBILE_BREAKPOINT = 640;
const MOBILE_COLLAPSED_HEIGHT = 320;
const DEFAULT_COLLAPSED_HEIGHT = 420;
const FADE_HEIGHT_PX = 72;
const EXPAND_TRANSITION_MS = 220;

function useResponsiveCollapsedHeight(explicit?: number) {
  const [height, setHeight] = useState<number>(() => {
    if (explicit != null) return explicit;
    if (typeof window === "undefined") return DEFAULT_COLLAPSED_HEIGHT;
    return window.innerWidth < MOBILE_BREAKPOINT
      ? MOBILE_COLLAPSED_HEIGHT
      : DEFAULT_COLLAPSED_HEIGHT;
  });

  useEffect(() => {
    if (explicit != null) {
      setHeight(explicit);
      return;
    }
    if (typeof window === "undefined") return;
    const compute = () =>
      setHeight(
        window.innerWidth < MOBILE_BREAKPOINT
          ? MOBILE_COLLAPSED_HEIGHT
          : DEFAULT_COLLAPSED_HEIGHT,
      );
    compute();
    window.addEventListener("resize", compute);
    return () => window.removeEventListener("resize", compute);
  }, [explicit]);

  return height;
}

export function FoldCurtain({
  children,
  collapsedHeight: explicitCollapsedHeight,
  activationBuffer = 120,
  moreLabel = "Show more",
  lessLabel = "Show less",
  className,
  contentClassName,
  toggleClassName,
  expanded: controlledExpanded,
  onExpandedChange,
  disabled = false,
  keepPositionOnCollapse = false,
  collapseBeforeMeasure = false,
}: FoldCurtainProps) {
  const collapsedHeight = useResponsiveCollapsedHeight(explicitCollapsedHeight);
  const contentRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLDivElement>(null);
  const collapseFromTopRef = useRef<number | null>(null);
  const [naturalHeight, setNaturalHeight] = useState(0);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const [hasMeasured, setHasMeasured] = useState(false);
  const [allowTransition, setAllowTransition] = useState(false);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => {
      setNaturalHeight(el.scrollHeight);
      setHasMeasured(true);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const shouldCurtain = !disabled && hasMeasured && naturalHeight >= collapsedHeight + activationBuffer;
  const isClipped = shouldCurtain && !expanded;
  // Before measuring, a body that may fold is held at the collapsed height:
  // after measurement it can only grow (short bodies, toggle row), never
  // shrink, so a scroll position restored in between is not clamped.
  const clipUntilMeasured = collapseBeforeMeasure && !hasMeasured && !disabled && !expanded;

  // Runs after the collapse commit, before paint and before any ResizeObserver
  // reconciliation, so the reader never sees the jump.
  useLayoutEffect(() => {
    const previousTop = collapseFromTopRef.current;
    collapseFromTopRef.current = null;
    const toggle = toggleRef.current;
    if (previousTop === null || !toggle || expanded) return;
    const delta = toggle.getBoundingClientRect().top - previousTop;
    if (!delta) return;
    const scroller = scrollParentOf(toggle);
    if (scroller) {
      scroller.scrollTop += delta;
      // Let scroll owners (e.g. TaskMessageScroller) re-read their reading
      // anchor now, instead of undoing this compensation on their next resize.
      scroller.dispatchEvent(new Event("scroll"));
    } else {
      window.scrollTo({ top: window.scrollY + delta, behavior: "auto" });
      window.dispatchEvent(new Event("scroll"));
    }
  }, [expanded]);

  const toggleExpanded = () => {
    const next = !expanded;
    if (!next && keepPositionOnCollapse && toggleRef.current) {
      collapseFromTopRef.current = toggleRef.current.getBoundingClientRect().top;
      // Collapse instantly so the compensation lands on the final layout.
      setAllowTransition(false);
    } else {
      setAllowTransition(true);
    }
    if (controlledExpanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };

  const maskStyle = isClipped
    ? {
        WebkitMaskImage: `linear-gradient(to bottom, black 0, black calc(100% - ${FADE_HEIGHT_PX}px), transparent 100%)`,
        maskImage: `linear-gradient(to bottom, black 0, black calc(100% - ${FADE_HEIGHT_PX}px), transparent 100%)`,
      }
    : undefined;

  return (
    <div className={cn("fold-curtain", className)} data-expanded={expanded ? "true" : "false"}>
      <div
        ref={contentRef}
        className={cn(
          "fold-curtain__content relative overflow-hidden",
          allowTransition && "motion-safe:transition-(--tp-max-height) motion-reduce:transition-none",
          contentClassName,
        )}
        style={{
          maxHeight: isClipped || clipUntilMeasured
            ? `${collapsedHeight}px`
            : shouldCurtain
              ? `${naturalHeight}px`
              : undefined,
          transitionDuration: allowTransition ? `${EXPAND_TRANSITION_MS}ms` : undefined,
          transitionTimingFunction: "cubic-bezier(0.16, 1, 0.3, 1)",
          ...maskStyle,
        }}
      >
        {children}
      </div>
      {shouldCurtain ? (
        <div ref={toggleRef} className="fold-curtain__toggle mt-2 flex justify-center print:hidden">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            onClick={toggleExpanded}
            className={cn("h-7 px-2 text-xs text-muted-foreground hover:text-foreground", toggleClassName)}
          >
            {expanded ? lessLabel : moreLabel}
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
