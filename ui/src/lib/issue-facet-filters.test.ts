import { describe, expect, it } from "vitest";
import { issueFacetPath, issueFacetRequests, readIssueFacets } from "./issue-facet-filters";

describe("task facet URLs and requests", () => {
  it("opens All tasks with an encoded label and restores repeated filters", () => {
    expect(issueFacetPath("labelId", "a&b")).toBe("/issues?view=all&labelId=a%26b");
    expect(readIssueFacets(new URLSearchParams("labelId=a&labelId=b&labelId=a&labelId=&projectId=p")))
      .toEqual({ labels: ["a", "b"], projects: ["p"] });
  });
  it("keeps the project-page scope and preserves other API filters", () => {
    expect(issueFacetRequests({ labels: ["a", "b"], projects: ["other"] }, { projectId: "page", participantAgentId: "agent" }))
      .toEqual([
        { projectId: "page", labelId: "a", participantAgentId: "agent" },
        { projectId: "page", labelId: "b", participantAgentId: "agent" },
      ]);
  });
});
