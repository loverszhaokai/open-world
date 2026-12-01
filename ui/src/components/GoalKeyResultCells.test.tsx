// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GoalKeyResultCells, confidenceTone } from "./GoalKeyResultCells";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const empty = { progressPct: null, statusNote: null, confidence: null, blockers: null, blocked: false };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function cell(label: string) {
  return host.querySelector(`[aria-label="${label}"]`)!;
}

describe("GoalKeyResultCells", () => {
  it("shows a dash, never 0%, when nothing is filled in", async () => {
    await act(async () => root.render(<GoalKeyResultCells goal={empty} />));
    for (const label of ["Progress", "Status", "Confidence", "Dependencies and blockers"]) {
      expect(cell(label).textContent).toBe("—");
    }
    expect(host.textContent).not.toContain("%");
  });

  it("shows 0% when progress is explicitly zero", async () => {
    await act(async () => root.render(<GoalKeyResultCells goal={{ ...empty, progressPct: 0 }} />));
    expect(cell("Progress").textContent).toBe("0%");
  });

  it("renders filled values with the full status note on hover", async () => {
    const note = "灰度到 3/5 团队，等数据回收";
    await act(async () =>
      root.render(
        <GoalKeyResultCells
          goal={{ progressPct: 60, statusNote: note, confidence: 8, blockers: "等 PEN-123", blocked: true }}
        />,
      ),
    );
    expect(cell("Progress").textContent).toBe("60%");
    expect(cell("Status").getAttribute("title")).toBe(note);
    expect(cell("Confidence").textContent).toBe("8");
    expect(cell("Blocked")).not.toBeNull();
    expect(cell("Dependencies and blockers").textContent).toBe("等 PEN-123");
  });

  it("colors confidence by band", () => {
    expect(confidenceTone(7)).toContain("green");
    expect(confidenceTone(4)).toContain("amber");
    expect(confidenceTone(6)).toContain("amber");
    expect(confidenceTone(3)).toContain("red");
  });
});
