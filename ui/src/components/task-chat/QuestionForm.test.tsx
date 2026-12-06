// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaperclipQuestionResponse, PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import { QuestionForm } from "./QuestionForm";

vi.mock("./TaskChatRichInput", () => ({
  TaskChatRichInput: ({ value, onChange }: { value: string; onChange(value: string): void }) =>
    <textarea aria-label="Answer" value={value} onChange={event => onChange(event.target.value)} />,
}));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));

const questionSet: PaperclipQuestionSet = { schema: "paperclip.question_set.v1", questions: [
  { id: "draft", prompt: "Edit the draft", required: true, answerMode: "text", initialText: "  Draft\n漢字\n" },
] };

describe("QuestionForm initial text", () => {
  let container: HTMLDivElement;
  let root: Root;
  const submit = vi.fn();
  beforeEach(() => { localStorage.clear(); submit.mockReset(); container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); localStorage.clear(); });
  const input = () => container.querySelector("textarea")!;
  async function render(set = questionSet, initialResponse?: PaperclipQuestionResponse) {
    await act(async () => root.render(<QuestionForm id="edit" questionSet={set} initialResponse={initialResponse} draftKey="question-initial-text" onSubmit={submit} />));
  }
  async function edit(text: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function remount(set = questionSet) { await act(async () => root.unmount()); root = createRoot(container); await render(set); }
  it("shows exact editable text without sending until the operator submits", async () => {
    await render();
    expect(input().value).toBe("  Draft\n漢字\n");
    expect(submit).not.toHaveBeenCalled();
    await act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Submit answers")!.click());
    expect(submit).toHaveBeenCalledExactlyOnceWith({ schema: "paperclip.question_response.v1", answers: { draft: { text: "  Draft\n漢字\n" } } });
  });
  it("preserves edits through a refreshed request and reload instead of reapplying a default", async () => {
    await render(); await edit("Operator edit\n");
    const refreshed = { ...questionSet, questions: [{ ...questionSet.questions[0]!, initialText: "New provider default" }] };
    await render(refreshed); expect(input().value).toBe("Operator edit\n");
    await remount(refreshed); expect(input().value).toBe("Operator edit\n");
    expect(submit).not.toHaveBeenCalled();
  });
  it("retains an explicitly cleared draft and required validation across reload", async () => {
    await render(); await edit(""); await remount();
    expect(input().value).toBe("");
    expect(Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Submit answers")!.disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
  it("isolates pending requests with the same field ids and restores each edited draft when switching back", async () => {
    async function showRequest(id: string, initialText: string) {
      const set = { ...questionSet, questions: [{ ...questionSet.questions[0]!, initialText }] };
      await act(async () => root.render(
        <QuestionForm id={id} questionSet={set} draftKey={`question:${id}`} onSubmit={submit} />,
      ));
    }
    const storedText = (id: string) => JSON.parse(localStorage.getItem(`question:${id}`)!).answers.draft.text;

    await showRequest("request-a", "Provider draft A");
    await edit("Operator edit A");
    await showRequest("request-b", "Provider draft B");
    expect(input().value).toBe("Provider draft B");
    expect(storedText("request-a")).toBe("Operator edit A");
    expect(storedText("request-b")).toBe("Provider draft B");
    await edit("Operator edit B");

    await showRequest("request-a", "Refreshed provider draft A");
    expect(input().value).toBe("Operator edit A");
    await showRequest("request-b", "Refreshed provider draft B");
    expect(input().value).toBe("Operator edit B");
    expect(storedText("request-a")).toBe("Operator edit A");
    expect(storedText("request-b")).toBe("Operator edit B");
    expect(submit).not.toHaveBeenCalled();
    await act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Submit answers")!.click());
    expect(submit).toHaveBeenCalledExactlyOnceWith({ schema: "paperclip.question_response.v1", answers: { draft: { text: "Operator edit B" } } });
  });

  it("prefers an existing response and keeps text constraints on defaults", async () => {
    await render(questionSet, { schema: "paperclip.question_response.v1", answers: { draft: { text: "Existing answer" } } });
    expect(input().value).toBe("Existing answer");
    await act(async () => root.unmount()); localStorage.clear(); root = createRoot(container);
    await render({ ...questionSet, questions: [{ ...questionSet.questions[0]!, initialText: "bad", textValidation: { minLength: 5 } }] });
    expect(input().value).toBe("bad");
    expect(Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Submit answers")!.disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("QuestionForm answer note", () => {
  let container: HTMLDivElement;
  let root: Root;
  const submit = vi.fn();
  const cancel = vi.fn();
  const twoQuestions: PaperclipQuestionSet = { schema: "paperclip.question_set.v1", questions: [
    { id: "boost", prompt: "How should organic winners be boosted?", required: true, answerMode: "single_select",
      options: [{ id: "spark", label: "Spark Ads" }, { id: "none", label: "Do not boost" }], customAnswer: { enabled: true } },
    { id: "budget", prompt: "Budget cap?", required: false, answerMode: "single_select",
      options: [{ id: "low", label: "Low" }] },
  ] };
  const note = "跑之前，你先帮我把历史上 spark 加热做个分析，\n等我分析完再决定。";
  beforeEach(() => { localStorage.clear(); submit.mockReset(); cancel.mockReset(); container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); localStorage.clear(); });
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find(candidate => candidate.textContent?.trim() === label)!;
  const noteInput = () => container.querySelector<HTMLTextAreaElement>("[data-testid='question-answer-note'] textarea");
  async function render(noteEnabled = true) {
    await act(async () => root.render(
      <QuestionForm id="boost-form" questionSet={twoQuestions} draftKey="question-note" noteEnabled={noteEnabled} onSubmit={submit} onCancel={cancel} />,
    ));
  }
  async function type(element: HTMLTextAreaElement, text: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, text);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function answerAndReachLastPage() {
    await act(async () => container.querySelector<HTMLButtonElement>("#boost-form-boost-spark")!.click());
    await act(async () => button("Next").click());
  }

  it("offers one card-level note on the last page and sends it beside the selected option", async () => {
    await render();
    expect(noteInput()).toBeNull();
    await answerAndReachLastPage();
    expect(noteInput()).not.toBeNull();
    await type(noteInput()!, `  ${note}  `);
    await act(async () => button("Submit answers").click());
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      { schema: "paperclip.question_response.v1", answers: { boost: { selectedOptionIds: ["spark"] } } },
      note,
    );
  });

  it("keeps the original single-argument submit when the note is blank or disabled", async () => {
    await render();
    await answerAndReachLastPage();
    await type(noteInput()!, "   \n ");
    await act(async () => button("Submit answers").click());
    expect(submit.mock.calls[0]).toEqual([{ schema: "paperclip.question_response.v1", answers: { boost: { selectedOptionIds: ["spark"] } } }]);

    await act(async () => root.unmount()); localStorage.clear(); root = createRoot(container); submit.mockReset();
    await render(false);
    await answerAndReachLastPage();
    expect(noteInput()).toBeNull();
  });

  it("works alongside an Other answer without replacing it", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>("#boost-form-boost-custom")!.click());
    await type(container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Answer']")!, "Boost only the top 3");
    await act(async () => button("Next").click());
    await type(noteInput()!, note);
    await act(async () => button("Submit answers").click());
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      { schema: "paperclip.question_response.v1", answers: { boost: { selectedOptionIds: [], customText: "Boost only the top 3" } } },
      note,
    );
  });

  it("keeps the note draft after a failed submit and across reload, and Cancel never submits", async () => {
    submit.mockRejectedValueOnce(new Error("Network down"));
    await render();
    await answerAndReachLastPage();
    await type(noteInput()!, note);
    await act(async () => button("Submit answers").click());
    expect(container.textContent).toContain("Network down");
    expect(noteInput()!.value).toBe(note);
    expect(JSON.parse(localStorage.getItem("question-note")!).note).toBe(note);

    await act(async () => root.unmount()); root = createRoot(container);
    await render();
    expect(noteInput()!.value).toBe(note);
    submit.mockResolvedValueOnce(undefined);
    await act(async () => button("Submit answers").click());
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(expect.anything(), note);
    expect(localStorage.getItem("question-note")).toBeNull();

    await act(async () => root.unmount()); root = createRoot(container);
    await render();
    await answerAndReachLastPage();
    await type(noteInput()!, note);
    await act(async () => button("Cancel").click());
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(2);
  });
});
