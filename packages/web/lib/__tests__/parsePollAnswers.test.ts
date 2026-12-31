import { describe, expect, test } from "bun:test";
import { parsePollAnswers, pollClosedLabel, pollDeadline } from "../pollPayload";

const q = (question: string, ...labels: string[]) => ({ question, options: labels.map(label => ({ label })) });

describe("parsePollAnswers", () => {
  test("a question holding quotes still finds its answer", () => {
    const question = q('Does "deploy all" include Union production, or just codecast?', "Codecast only", "Codecast and Union");
    const content = 'Your questions have been answered: "Does "deploy all" include Union production, or just codecast?"="Codecast only". You can now continue with these answers in mind.';
    expect(parsePollAnswers([question], content)).toEqual({ [question.question]: "Codecast only" });
  });

  test("an option label holding quotes, followed by a preview with quotes", () => {
    const question = q("Which style?", 'Use "inverted" cards', "Plain");
    const content = 'Your questions have been answered: "Which style?"="Use "inverted" cards" selected preview:\n"x"="y". You can now continue with these answers in mind.';
    expect(parsePollAnswers([question], content)).toEqual({ "Which style?": 'Use "inverted" cards' });
  });

  test("several questions, a multi-select join and a custom answer", () => {
    const a = q("First?", "A", "B");
    const b = q("Second?", "X", "Y");
    const c = q("Third?", "M", "N");
    const content = 'Your questions have been answered: "First?"="A, B", "Second?"="X", "Third?"="something else". You can now continue with these answers in mind.';
    expect(parsePollAnswers([a, b, c], content)).toEqual({ "First?": "A, B", "Second?": "X", "Third?": "something else" });
  });

  test("no result, or an unanswered question, yields nothing", () => {
    expect(parsePollAnswers([q("First?", "A")], undefined)).toEqual({});
    expect(parsePollAnswers([q("First?", "A")], "User declined to answer questions")).toEqual({});
  });
});

describe("a question the daemon closed", () => {
  const yesNo = q("Do you want to proceed?", "Yes", "No");

  test("an answer from the app lights its option", () => {
    expect(parsePollAnswers([yesNo], "Answered from the app: Yes")).toEqual({ "Do you want to proceed?": "Yes" });
  });

  test("a dialog that closed in the terminal reads as closed, not open", () => {
    const answers = parsePollAnswers([yesNo], "Closed in the terminal");
    expect(answers).toEqual({});
    expect(pollClosedLabel({ content: "Closed in the terminal" }, answers)).toBe("Closed in the terminal");
  });

  test("open, answered, and long rejection prose", () => {
    expect(pollClosedLabel(undefined, {})).toBeNull();
    expect(pollClosedLabel({ content: "Answered from the app: Yes" }, { "Do you want to proceed?": "Yes" })).toBeNull();
    expect(pollClosedLabel({ content: "The user doesn't want to proceed with this tool use. The tool use was rejected." }, {})).toBe("Closed without an answer");
  });
});

describe("the result the daemon writes when it closes a card for an OpenCode question (cli/src/opencodeServe/forms.ts, formCard.ts)", () => {
  const runtime = q("Which runtime?", "Bun", "Node");
  const goals = q("What matters?", "Fast", "Small");
  const said = (pairs: string) => `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`;

  test("picks and typed words are read back as the card's answers", () => {
    expect(parsePollAnswers([runtime, goals], said('"Which runtime?"="Node", "What matters?"="Fast"'))).toEqual({ "Which runtime?": "Node", "What matters?": "Fast" });
    expect(parsePollAnswers([runtime, goals], said('"Which runtime?"="Deno", "What matters?"="Fast, Small"'))).toEqual({ "Which runtime?": "Deno", "What matters?": "Fast, Small" });
  });

  test("a card closed with no one waiting says so in a short label, and reads as no answer", () => {
    for (const closed of ["The question is closed: nobody waits for it", "The question is closed: the session ended", "The question is closed: your answer was lost", "The question is closed: answer not accepted"]) {
      expect(parsePollAnswers([runtime], closed)).toEqual({});
      expect(pollClosedLabel({ content: closed }, {})).toBe(closed);
    }
  });
});

describe("pollDeadline", () => {
  test("counts down in M:SS and expires at the deadline", () => {
    expect(pollDeadline(undefined, 0)).toBeNull();
    expect(pollDeadline(100_500, 0)).toEqual({ expired: false, left: "1:41" });
    expect(pollDeadline(5_000, 5_000)).toEqual({ expired: true, left: "0:00" });
  });
});
