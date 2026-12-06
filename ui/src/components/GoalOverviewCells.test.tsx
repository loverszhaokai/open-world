// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GoalOverviewCells, GoalOverviewColumnHeader } from "./GoalOverviewCells";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const empty = {
  progressPct: null,
  statusNote: null,
  blockers: null,
  blocked: false,
  ownerAgentId: null,
  updatedAt: new Date(),
  status: "active" as const,
};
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

describe("GoalOverviewCells", () => {
  it("shows dashes and 'Not set' instead of invented values", async () => {
    await act(async () => root.render(<GoalOverviewCells goal={empty} owner={null} />));
    expect(cell("Progress").textContent).toBe("—");
    expect(cell("Latest update").textContent).toBe("—");
    expect(cell("Blockers and dependencies").textContent).toContain("—");
    expect(cell("Owner").textContent).toContain("Not set");
    expect(host.textContent).not.toContain("%");
  });

  it("keeps 0% and 100% distinct from unset", async () => {
    await act(async () => root.render(<GoalOverviewCells goal={{ ...empty, progressPct: 0 }} owner={null} />));
    expect(cell("Progress").textContent).toBe("0%");
    await act(async () => root.render(<GoalOverviewCells goal={{ ...empty, progressPct: 100 }} owner={null} />));
    expect(cell("Progress").textContent).toBe("100%");
  });

  it("puts the full text on hover for truncated update and blocker", async () => {
    const note = "验通一次，待稳定复现，下一步在 48 并发下重跑三轮再看";
    const blockers = "依赖 KR6 并发稳定";
    await act(async () =>
      root.render(
        <GoalOverviewCells
          goal={{ ...empty, progressPct: 50, statusNote: note, blockers, blocked: true, ownerAgentId: "a1" }}
          owner={{ name: "CAO" }}
        />,
      ),
    );
    expect(cell("Latest update").getAttribute("title")).toBe(note);
    expect(cell("Blockers and dependencies").getAttribute("title")).toBe(blockers);
    expect(cell("Blocked")).toBeTruthy();
    expect(cell("Owner").textContent).toContain("CAO");
  });

  it("labels updatedAt as a record edit time, not a progress time", async () => {
    await act(async () => root.render(<GoalOverviewCells goal={empty} owner={null} />));
    const edited = cell("Record last edited");
    expect(edited.textContent).toContain("edited");
    expect(edited.getAttribute("title")).toContain("not a progress timestamp");
  });

  it("never renders the unnamed confidence number", async () => {
    await act(async () =>
      root.render(
        <>
          <GoalOverviewColumnHeader />
          <GoalOverviewCells goal={{ ...empty, confidence: 8 } as typeof empty} owner={null} />
        </>,
      ),
    );
    expect(host.querySelector('[aria-label="Confidence"]')).toBeNull();
    expect(host.textContent).not.toMatch(/confidence/i);
  });
});
