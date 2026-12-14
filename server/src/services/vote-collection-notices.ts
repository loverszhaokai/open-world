/**
 * The comments the vote-collection backstop posts — PEN-1856.
 *
 * Every notice here is an in-platform issue comment and nothing else: an
 * `@` mention plus a wake is the whole alerting surface the CEO signed off on.
 * No builder names a chat channel, an email or any other outbound route, so
 * there is no path from this module to an external send.
 *
 * Bodies are Chinese because their readers are: these notices land in the
 * convener's, the approver's and Kai's feeds, and the governance they describe
 * (两票 / 发卡单 / 点卡) has no English form in use here. Identifiers and code
 * stay English, matching the rest of the server.
 */

import { buildAgentMentionHref } from "@paperclipai/shared";
import type { IssueCommentMetadata, IssueCommentPresentation } from "@paperclipai/shared";
import { issueLinkRow, keyValueRow, systemNoticePresentation, type NoticeMetadataRow } from "./recovery/notice-format.js";
import type { VoteConclusion, VoteProblem } from "./vote-collection.js";

export type VoteCollectionNotice = {
  body: string;
  presentation: IssueCommentPresentation;
  metadata: IssueCommentMetadata;
};

export type NoticeAgent = { id: string; name: string | null };

export type NoticeIssue = { id: string; identifier: string | null; title: string };

function mention(agent: NoticeAgent | null | undefined): string {
  if (!agent) return "（未指定）";
  return `[${agent.name ?? "未命名"}](${buildAgentMentionHref(agent.id)})`;
}

function mentionList(agents: NoticeAgent[]): string {
  return agents.length > 0 ? agents.map((agent) => mention(agent)).join(" ") : "（未指定）";
}

function issueRef(issue: NoticeIssue | null | undefined): string {
  if (!issue) return "（未知单）";
  return issue.identifier ? `${issue.identifier}（${issue.title}）` : issue.title;
}

function metadata(rows: NoticeMetadataRow[], title: string): IssueCommentMetadata {
  return { version: 1, sections: [{ title, rows }] };
}

function conclusionLines(conclusions: VoteConclusion[], voters: Map<string, NoticeAgent | null>): string[] {
  return conclusions.map((conclusion) => {
    const voter = voters.get(conclusion.issueId);
    const who = voter ? voter.name ?? "未命名" : "未知投票人";
    const where = conclusion.identifier ?? conclusion.issueId;
    const rationale = conclusion.rationale.length > 0 ? ` —— ${conclusion.rationale.join(" / ")}` : "";
    return `- **${who}**（${where}）：\`${conclusion.conclusion}\`${rationale}`;
  });
}

const CARD_UNTOUCHED_NOTE =
  "平台只做摘要和提醒，**没有、也不会动这张卡**；点卡仍然是人的动作。";

/**
 * Votes agree. Summarize them onto 发卡单 and tell the approver they may click.
 * Deliberately worded as "可以去点卡", never as a release: PEN-1856's first
 * hard constraint is that two matching votes are not an approval.
 */
export function buildVoteCollectionSummaryNotice(input: {
  conclusions: VoteConclusion[];
  conclusion: string;
  voters: Map<string, NoticeAgent | null>;
  approver: NoticeAgent | null;
  convenerIssue: NoticeIssue | null;
  cardInteractionId: string;
  clickDeadlineMinutes: number;
}): VoteCollectionNotice {
  const body = [
    `两票已收齐，结论一致：\`${input.conclusion}\`。`,
    "",
    ...conclusionLines(input.conclusions, input.voters),
    "",
    `${mention(input.approver)} 两票一致 = **可以去点卡**了，请点本单上的卡 \`${input.cardInteractionId.slice(0, 8)}\`。`,
    "",
    `${CARD_UNTOUCHED_NOTE}${input.clickDeadlineMinutes > 0 ? `${input.clickDeadlineMinutes} 分钟内没点，平台会把这张单升级给召集人和放行人。` : ""}`,
  ].join("\n");
  return {
    body,
    presentation: systemNoticePresentation({ tone: "info", title: "两票已收齐，可以点卡" }),
    metadata: metadata(
      [
        keyValueRow("一致结论", input.conclusion),
        keyValueRow("卡", input.cardInteractionId),
        issueLinkRow("召集单", input.convenerIssue),
        keyValueRow("点卡期限", `${input.clickDeadlineMinutes} 分钟`),
      ],
      "收票结果",
    ),
  };
}

/**
 * Votes disagree. Stop on 发卡单 and say so; the human decides from here. No
 * click is requested and no deadline starts, so nothing nags anyone into
 * acting on a split vote.
 */
export function buildVoteCollectionHaltNotice(input: {
  conclusions: VoteConclusion[];
  voters: Map<string, NoticeAgent | null>;
  convener: NoticeAgent | null;
  convenerIssue: NoticeIssue | null;
  cardInteractionId: string;
}): VoteCollectionNotice {
  const body = [
    "两票**不一致**，按规则就地停住，**不执行、留给 Kai 本人定**。",
    "",
    ...conclusionLines(input.conclusions, input.voters),
    "",
    `${mention(input.convener)} 请把这张单带给 Kai；在他定之前不要点卡、也不要替他选。`,
    "",
    `${CARD_UNTOUCHED_NOTE}平台不会因为这张卡没点而催任何人。`,
  ].join("\n");
  return {
    body,
    presentation: systemNoticePresentation({ tone: "warning", title: "两票不一致，停住留给 Kai" }),
    metadata: metadata(
      [
        ...input.conclusions.map((conclusion, index) =>
          keyValueRow(`第 ${index + 1} 票`, `${conclusion.identifier ?? conclusion.issueId}: ${conclusion.conclusion}`),
        ),
        keyValueRow("卡", input.cardInteractionId),
        issueLinkRow("召集单", input.convenerIssue),
      ],
      "收票结果",
    ),
  };
}

/**
 * The card has sat pending past its deadline with agreeing votes on the table.
 * Escalates on 发卡单 to the convener and the approver (PEN-1856: CAO + CEO).
 */
export function buildVoteCollectionUnclickedNotice(input: {
  waitedMs: number;
  escalationAgents: NoticeAgent[];
  cardInteractionId: string;
  conclusion: string | null;
  convenerIssue: NoticeIssue | null;
}): VoteCollectionNotice {
  const waitedMinutes = Math.floor(input.waitedMs / 60_000);
  const body = [
    `两票一致的结论已经贴回 **${waitedMinutes} 分钟**，这张卡还没人点。`,
    "",
    `${mentionList(input.escalationAgents)} 这是**升级**：请点卡，或者说明为什么先不点。`,
    "",
    `${CARD_UNTOUCHED_NOTE}这条升级只发站内，不走任何对外通道。`,
  ].join("\n");
  return {
    body,
    presentation: systemNoticePresentation({ tone: "warning", title: `卡已 ${waitedMinutes} 分钟没人点` }),
    metadata: metadata(
      [
        keyValueRow("已等", `${waitedMinutes} 分钟`),
        keyValueRow("卡", input.cardInteractionId),
        keyValueRow("一致结论", input.conclusion ?? "unknown"),
        issueLinkRow("召集单", input.convenerIssue),
      ],
      "收票升级",
    ),
  };
}

/**
 * The votes landed but the convener's wake never arrived. Posted on 召集单:
 * without this, "靠 CAO 记性" would just have become "靠一条通知没丢"
 * (PEN-1856, COO constraint ③).
 */
export function buildVoteCollectionWakeFailureNotice(input: {
  wakeStatus: string | null;
  convener: NoticeAgent | null;
  escalationAgents: NoticeAgent[];
  cardIssue: NoticeIssue | null;
  cardInteractionId: string;
}): VoteCollectionNotice {
  const body = [
    "票齐了，但**唤醒召集人这一步没成**" +
      `（唤醒状态：\`${input.wakeStatus ?? "从未建立"}\`），所以这条按升级处理。`,
    "",
    `${mentionList([
      ...(input.convener ? [input.convener] : []),
      ...input.escalationAgents.filter((agent) => agent.id !== input.convener?.id),
    ])} 收票这一步现在没有主人，请接手。`,
    "",
    `发卡单：${issueRef(input.cardIssue)}，卡 \`${input.cardInteractionId.slice(0, 8)}\`。`,
    "",
    CARD_UNTOUCHED_NOTE,
  ].join("\n");
  return {
    body,
    presentation: systemNoticePresentation({ tone: "danger", title: "票齐了但没叫醒召集人" }),
    metadata: metadata(
      [
        keyValueRow("唤醒状态", input.wakeStatus ?? "从未建立"),
        issueLinkRow("发卡单", input.cardIssue),
        keyValueRow("卡", input.cardInteractionId),
      ],
      "收票升级",
    ),
  };
}

const VOTE_PROBLEM_REASONS: Record<VoteProblem["reason"], string> = {
  abandoned: "票单被取消，这一票不会再有了",
  conclusion_unreadable: "读不出结论（正文里没有 `票：<选项>` 这一行）",
};

/**
 * A vote cannot be read mechanically. Escalates on 召集单 and asks a person to
 * supply it — the platform never infers a vote from prose.
 */
export function buildVoteCollectionUnusableNotice(input: {
  problems: VoteProblem[];
  voters: Map<string, NoticeAgent | null>;
  convener: NoticeAgent | null;
  cardIssue: NoticeIssue | null;
}): VoteCollectionNotice {
  const body = [
    "票单都结了，但有票**没法机械地读出来**，所以平台停在这里，不猜。",
    "",
    ...input.problems.map((problem) => {
      const voter = input.voters.get(problem.issueId);
      const who = voter ? voter.name ?? "未命名" : "未知投票人";
      return `- **${who}**（${problem.identifier ?? problem.issueId}）：${VOTE_PROBLEM_REASONS[problem.reason]}`;
    }),
    "",
    `${mention(input.convener)} 请让投票人在票单上补一行 \`票：<选项>\`（取消的票要重开一张），或者自己把结论转写上去。`,
    "",
    `发卡单：${issueRef(input.cardIssue)}。${CARD_UNTOUCHED_NOTE}`,
  ].join("\n");
  return {
    body,
    presentation: systemNoticePresentation({ tone: "warning", title: "有票读不出结论" }),
    metadata: metadata(
      [
        ...input.problems.map((problem) =>
          keyValueRow(problem.identifier ?? problem.issueId, VOTE_PROBLEM_REASONS[problem.reason]),
        ),
        issueLinkRow("发卡单", input.cardIssue),
      ],
      "收票升级",
    ),
  };
}

/**
 * The convening record itself did not validate. Reported on 召集单 so a
 * malformed declaration fails loudly rather than collecting nothing.
 */
export function buildVoteCollectionRecordRejectedNotice(input: {
  errors: string[];
  documentKey: string;
}): VoteCollectionNotice {
  const body = [
    `\`${input.documentKey}\` 文档读不成一份有效的收票记录，**这次召集没有被平台接管**。`,
    "",
    ...input.errors.slice(0, 10).map((error) => `- ${error}`),
    "",
    "改完文档平台会自动重试；在那之前票齐不会自动唤醒、也不会自动贴回发卡单。",
  ].join("\n");
  return {
    body,
    presentation: systemNoticePresentation({ tone: "danger", title: "收票记录无效" }),
    metadata: metadata(
      input.errors.slice(0, 10).map((error, index) => keyValueRow(`问题 ${index + 1}`, error)),
      "收票记录",
    ),
  };
}
