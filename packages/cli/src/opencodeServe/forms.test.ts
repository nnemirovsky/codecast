// A form of OpenCode's, as the question card sees it and as the server wants its answer. Pure.
import { describe, expect, test } from "bun:test";
import { askAnswerFromPoll, OWN_WORDS_PREFIX } from "../claudeSdk/pollAnswer.js";
import type { FormInfo } from "./api.js";
import { planForm, type FormPlan } from "./forms.js";

const form = (fields: Array<Record<string, unknown>>, title = "Ask"): FormInfo => ({ id: "frm_1", sessionID: "ses_1", title, fields });
const ask = (plan: FormPlan) => { if (plan.kind !== "ask") throw new Error(`cancelled: ${plan.why}`); return plan; };
const why = (plan: FormPlan) => { if (plan.kind !== "cancel") throw new Error("shown"); return plan.why; };

const opts = [{ value: "a", label: "Alpha", description: "first" }, { value: "b", label: "Beta" }];

describe("what a form becomes on the question card", () => {
  test("every field is one question: options, several choices, a yes or no", () => {
    const plan = ask(planForm(form([
      { key: "one", type: "string", title: "One?", options: opts },
      { key: "many", type: "multiselect", title: "Many?", options: opts },
      { key: "flag", type: "boolean", description: "Flag?" },
    ])));
    expect(plan.input.questions).toEqual([
      { question: "One?", multiSelect: false, options: [{ label: "Alpha", description: "first" }, { label: "Beta" }] },
      { question: "Many?", multiSelect: true, options: [{ label: "Alpha", description: "first" }, { label: "Beta" }] },
      { question: "Flag?", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] },
    ]);
  });

  test("two fields with the same words are still two questions", () => {
    const plan = ask(planForm(form([{ key: "a", type: "boolean", title: "Same?" }, { key: "b", type: "boolean", title: "Same?" }])));
    expect(plan.input.questions.map((q) => q.question)).toEqual(["Same?", "Same? (2)"]);
  });

  test("a field with nothing to say about itself is asked by its key", () => {
    expect(ask(planForm(form([{ key: "name", type: "string" }]))).input.questions[0]!.question).toBe("name");
  });
});

describe("what cannot be shown honestly is cancelled, with the reason", () => {
  test.each([
    ["an external step", [{ key: "k", type: "external", url: "https://example.com", title: "Log in" }], "needs a step outside codecast (Log in, at https://example.com)"],
    ["a field that depends on another answer", [{ key: "k", type: "string", title: "Why?", when: [{ key: "x", op: "eq", value: "y" }] }], "appears only for some earlier answers"],
    ["a hidden field with no default", [{ key: "k", type: "string", title: "Token", hidden: true }], "hidden field with no default"],
    ["a list with no options", [{ key: "k", type: "multiselect", title: "Pick", options: [] }], "a list to pick from with no options"],
    ["two options with one label", [{ key: "k", type: "string", title: "Pick", options: [{ value: "a", label: "Same" }, { value: "b", label: "Same" }] }], "two options with the same label"],
    ["a label that holds a comma", [{ key: "k", type: "multiselect", title: "Pick", options: [{ value: "a", label: "x, y" }] }], "contains a comma"],
    ["a kind it does not know", [{ key: "k", type: "date", title: "When" }], "(date)"],
    ["a form of only hidden fields", [{ key: "k", type: "string", hidden: true, default: "x" }], "asks nothing a person can answer"],
    ["words mixed with picks", [{ key: "a", type: "string", title: "Name?" }, { key: "b", type: "boolean", title: "Ok?" }], "words only as the answer to a whole form"],
  ])("%s", (_name, fields, reason) => {
    expect(why(planForm(form(fields as Array<Record<string, unknown>>)))).toContain(reason);
  });
});

describe("what the person's answer becomes", () => {
  const answerOf = (plan: FormPlan, a: Parameters<Extract<FormPlan, { kind: "ask" }>["answer"]>[0]) => ask(plan).answer(a);

  test("a pick goes back as the option's value, several as a list, a yes or no as a boolean, a hidden default untouched", () => {
    const plan = planForm(form([
      { key: "one", type: "string", title: "One?", options: opts },
      { key: "many", type: "multiselect", title: "Many?", options: opts },
      { key: "flag", type: "boolean", title: "Flag?" },
      { key: "hid", type: "integer", hidden: true, default: 5 },
    ]));
    expect(answerOf(plan, { behavior: "allow", updatedInput: { answers: { "One?": "Beta", "Many?": "Alpha, Beta", "Flag?": "Yes" } } })).toEqual({ kind: "reply", answer: { hid: 5, one: "b", many: ["a", "b"], flag: true } });
  });

  test("the card's own answer for picks goes through unchanged", () => {
    const plan = ask(planForm(form([{ key: "one", type: "string", title: "One?", options: opts }])));
    const answer = askAnswerFromPoll(plan.input as unknown as Record<string, unknown>, { keys: ["2"] })!;
    expect(plan.answer(answer)).toEqual({ kind: "reply", answer: { one: "b" } });
  });

  test("words typed instead of picking are the answer of a form that takes words, in its own type", () => {
    const text = planForm(form([{ key: "name", type: "string", title: "Name?" }]));
    expect(answerOf(text, { behavior: "deny", message: `${OWN_WORDS_PREFIX}Ada` })).toEqual({ kind: "reply", answer: { name: "Ada" } });
    const num = planForm(form([{ key: "n", type: "number", title: "How much?" }]));
    expect(answerOf(num, { behavior: "deny", message: `${OWN_WORDS_PREFIX}2.5` })).toEqual({ kind: "reply", answer: { n: 2.5 } });
    const int = planForm(form([{ key: "n", type: "integer", title: "How many?" }]));
    expect(answerOf(int, { behavior: "deny", message: `${OWN_WORDS_PREFIX}2.5` })).toMatchObject({ kind: "cancel", message: expect.stringContaining("is not a whole number") });
    expect(answerOf(int, { behavior: "deny", message: `${OWN_WORDS_PREFIX}many` })).toMatchObject({ kind: "cancel", message: expect.stringContaining("is not a number") });
  });

  test("a choice that allows words (custom) takes them, and one that does not cancels with the person's words", () => {
    const custom = planForm(form([{ key: "c", type: "string", title: "Which?", custom: true, options: opts }]));
    expect(answerOf(custom, { behavior: "deny", message: `${OWN_WORDS_PREFIX}Gamma` })).toEqual({ kind: "reply", answer: { c: "Gamma" } });
    const closed = planForm(form([{ key: "c", type: "string", title: "Which?", options: opts }]));
    expect(answerOf(closed, { behavior: "deny", message: `${OWN_WORDS_PREFIX}Gamma` })).toEqual({ kind: "cancel", message: `${OWN_WORDS_PREFIX}Gamma` });
  });

  test("words in a form of several questions are not split among them: the form is cancelled with the words", () => {
    const plan = planForm(form([{ key: "a", type: "boolean", title: "A?" }, { key: "b", type: "boolean", title: "B?" }]));
    expect(answerOf(plan, { behavior: "deny", message: `${OWN_WORDS_PREFIX}neither` })).toEqual({ kind: "cancel", message: `${OWN_WORDS_PREFIX}neither` });
  });

  test("dismissed, or a required question left unanswered, or a pick that is not an option, cancels with the reason", () => {
    const plan = planForm(form([{ key: "a", type: "string", title: "A?", required: true, options: opts }, { key: "b", type: "boolean", title: "B?" }]));
    expect(answerOf(plan, { behavior: "allow" })).toMatchObject({ kind: "cancel", message: expect.stringContaining("dismissed") });
    expect(answerOf(plan, { behavior: "allow", updatedInput: { answers: { "B?": "Yes" } } })).toEqual({ kind: "cancel", message: "No answer was given to: A?" });
    expect(answerOf(plan, { behavior: "allow", updatedInput: { answers: { "A?": "Gamma" } } })).toMatchObject({ kind: "cancel", message: expect.stringContaining('"Gamma" is not one of the options of "A?"') });
    expect(answerOf(plan, { behavior: "deny", message: "The user dismissed the question." })).toEqual({ kind: "cancel", message: "The user dismissed the question." });
  });

  test("a question left unanswered that need not be answered is left out of the answer", () => {
    const plan = planForm(form([{ key: "a", type: "string", title: "A?", options: opts }, { key: "b", type: "boolean", title: "B?" }]));
    expect(answerOf(plan, { behavior: "allow", updatedInput: { answers: { "B?": "No" } } })).toEqual({ kind: "reply", answer: { b: false } });
  });
});
