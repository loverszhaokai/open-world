import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Goal } from "@paperclipai/shared";
import { Routes, Route } from "@/lib/router";
import { Goals } from "@/pages/Goals";
import { expect, within } from "storybook/test";
import { storybookAgents } from "../../fixtures/paperclipData";
import {
  prepareFixtureApi,
  type FixtureState,
} from "../../support/capability-gaps/api";

function GoalsOverview() {
  return (
    <Routes>
      <Route path="/PAP/goals" element={<Goals />} />
    </Routes>
  );
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
const ownerId = storybookAgents[0]!.id;

function goal(partial: Partial<Goal> & Pick<Goal, "id" | "title">): Goal {
  return {
    companyId: "company-storybook",
    description: null,
    level: "team",
    status: "active",
    parentId: null,
    ownerAgentId: null,
    progressPct: null,
    statusNote: null,
    confidence: null,
    blockers: null,
    blocked: false,
    createdAt: hoursAgo(400),
    updatedAt: hoursAgo(5),
    ...partial,
  };
}

// Mirrors the shape of the real O2 tree: filled, partial, empty, 0%, 100%,
// blocked, ownerless and nested rows.
const goals: Goal[] = [
  goal({ id: "o1", title: "26Q4 O1 · Q4 买量增长", level: "company", ownerAgentId: ownerId, progressPct: 35, statusNote: "KR1 素材挖掘推进中，KR2 预算调整待复盘", updatedAt: hoursAgo(20) }),
  goal({ id: "o1-kr1", parentId: "o1", title: "KR1 · 投放效率优化", ownerAgentId: ownerId, progressPct: 0, statusNote: "刚立项，基线数据还在拉", updatedAt: hoursAgo(2) }),
  goal({ id: "o1-kr1-1", parentId: "o1-kr1", level: "agent", title: "KR1.1 · 新卖点和素材挖掘", ownerAgentId: ownerId, progressPct: 100, statusNote: "首批 12 组素材已上线，CTR 提升 8%", updatedAt: hoursAgo(30) }),
  goal({ id: "o1-kr1-2", parentId: "o1-kr1", level: "agent", title: "KR1.2 · 老卖点素材优化", status: "planned" }),
  goal({ id: "o2", title: "26Q4 O2 · 打造业界领先的 agent 系统", level: "company", ownerAgentId: ownerId, updatedAt: hoursAgo(50) }),
  goal({ id: "o2-kr1", parentId: "o2", title: "KR1 · 换壳", ownerAgentId: ownerId, progressPct: 80, confidence: 8, statusNote: "已跑通，待固化（3200 端口灰度中，等观察期结束后切流）" }),
  goal({ id: "o2-kr2", parentId: "o2", title: "KR2 · 真人提需求 → agent 自主协作完成", ownerAgentId: ownerId, progressPct: 50, confidence: 6, statusNote: "验通一次，待稳定复现", blockers: "依赖 KR6 并发稳定" }),
  goal({ id: "o2-kr4", parentId: "o2", title: "KR4 · 接住日常工作流", ownerAgentId: ownerId, progressPct: 40, confidence: 5, statusNote: "Slack 通；邮箱/日历卡在授权", blockers: "Google Developer Project 审核未通过，等 IT 重新提交", blocked: true }),
  goal({ id: "o2-kr6", parentId: "o2", title: "KR6 · 规模 48 个 agent 并发", status: "planned", ownerAgentId: "agent-removed", progressPct: 15, confidence: 4, statusNote: "未达标，瓶颈已知", blockers: "依赖节流规矩 + 并发实测" }),
  goal({ id: "o2-kr7", parentId: "o2", title: "KR7 · 业界 AI / agent 平台学习", statusNote: "持续", blockers: "无 owner（ownerAgentId 未设置）" }),
];

const meta = {
  id: "feature-goals-overview",
  title: "Projects and execution/Goals and work alignment/Goals overview progress",
  component: GoalsOverview,
  parameters: {
    layout: "padded",
    initialEntries: ["/PAP/goals"],
    paperclip: {
      capabilities: ["goals/hierarchy", "goals/navigation"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Goals page with progress, latest update, blockers, owner and record-edit time from the company goals list plus one agents list. Confidence is intentionally not shown.",
    },
  },
  beforeEach: ({ parameters }) =>
    prepareFixtureApi(
      [
        { path: "/api/companies/company-storybook/goals", read: () => goals },
        { path: "/api/companies/company-storybook/agents", read: () => storybookAgents },
      ],
      parameters.fixtureState as FixtureState,
    ).cleanup,
} satisfies Meta<typeof GoalsOverview>;
export default meta;

type Story = StoryObj<typeof meta>;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("KR4 · 接住日常工作流")).toBeInTheDocument();
    await expect(canvas.getAllByText("Not set").length).toBeGreaterThan(0);
    await expect(canvasElement.querySelector('[aria-label="Confidence"]')).toBeNull();
  },
};
