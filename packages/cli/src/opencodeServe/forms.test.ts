// A form of OpenCode's, as the question card sees it and as the server wants its answer. Pure.
import { describe, expect, test } from "bun:test";
import { askAnswerFromPoll, OWN_WORDS_PREFIX } from "../claudeSdk/pollAnswer.js";
import type { FormInfo } from "./api.js";
import { planForm, type FormPlan } from "./forms.js";

const form = (fields: Array<Record<string, unknown>>, title = "Ask", metadata: Record<string, unknown> = { kind: "question" }): FormInfo => ({ id: "frm_1", sessionID: "ses_1", title, metadata, fields });
const ask = (plan: FormPlan) => { if (plan.kind !== "ask") throw new Error(`cancelled: ${plan.why}`); return plan; };
const why = (plan: FormPlan) => { if (plan.kind !== "cancel") throw new Error("shown"); return plan.why; };

/** An outcome without what the card closes with, which has its own tests. */
const bare = (o: { said?: string }): Record<string, unknown> => { const { said: _said, ...rest } = o; return rest; };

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
  const answerOf = (plan: FormPlan, a: Parameters<Extract<FormPlan, { kind: "ask" }>["answer"]>[0]) => bare(ask(plan).answer(a));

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
    expect(bare(plan.answer(answer))).toEqual({ kind: "reply", answer: { one: "b" } });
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
    expect(answerOf(closed, { behavior: "deny", message: `${OWN_WORDS_PREFIX}Gamma` })).toMatchObject({ kind: "cancel", message: expect.stringContaining(`${OWN_WORDS_PREFIX}Gamma`) });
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

describe("the form OpenCode's question tool makes (cli-rs/crates/acp/tests/acp/elicitation.rs)", () => {
  const real = form([
    { key: "q0", title: "Runtime", description: "Which runtime?", type: "string", options: [{ value: "Bun", label: "Bun", description: "Fast" }, { value: "Node", label: "Node", description: "Stable" }], custom: true },
    { key: "q1", title: "Goals", description: "What matters?", type: "multiselect", options: [{ value: "Fast", label: "Fast", description: "Speed" }], custom: true },
  ], "Questions");

  test("its description is the question and its title the header", () => {
    expect(ask(planForm(real)).input.questions).toEqual([
      { question: "Which runtime?", header: "Runtime", multiSelect: false, options: [{ label: "Bun", description: "Fast" }, { label: "Node", description: "Stable" }] },
      { question: "What matters?", header: "Goals", multiSelect: true, options: [{ label: "Fast", description: "Speed" }] },
    ]);
  });

  test("picks go back in its own types, and the card's own words answer replaces what was picked", () => {
    const plan = ask(planForm(real));
    expect(bare(plan.answer(askAnswerFromPoll(plan.input as unknown as Record<string, unknown>, { keys: ["2", "1", "Right"] })!))).toEqual({ kind: "reply", answer: { q0: "Node", q1: ["Fast"] } });
    expect(bare(plan.answer({ behavior: "allow", updatedInput: { answers: { "Which runtime?": "Deno", "What matters?": "Fast, Small" } } }))).toEqual({ kind: "reply", answer: { q0: "Deno", q1: ["Fast", "Small"] } });
    expect(plan.words).toBe(false); // two questions: words are not split among them
  });

  test("a form of one question that takes words is answered by words, a list's words as one more pick", () => {
    const one = ask(planForm(form([real.fields[1]!], "Questions")));
    expect(one.words).toBe(true);
    expect(bare(one.answer({ behavior: "deny", message: `${OWN_WORDS_PREFIX}Small` }))).toEqual({ kind: "reply", answer: { q1: ["Small"] } });
    expect(ask(planForm(form([{ key: "q0", title: "Name", description: "What name?", type: "string" }]))).words).toBe(true);
    expect(ask(planForm(form([{ key: "q0", title: "Pick", type: "string", options: opts }]))).words).toBe(false);
  });
});

describe("what OpenCode's own client shows, and refuses to", () => {
  test("only a question, or a web search provider's pick, is a question; a sign-in step, or a form that says nothing, is cancelled", () => {
    const fields = [{ key: "q0", title: "Which?", type: "string", options: opts }];
    expect(planForm(form(fields, "Ask", { kind: "question" })).kind).toBe("ask");
    expect(planForm(form(fields, "Ask", { kind: "websearch.provider" })).kind).toBe("ask");
    expect(why(planForm(form(fields, "Ask", { kind: "mcp-elicitation" })))).toContain('"mcp-elicitation" step of OpenCode\'s own');
    expect(why(planForm(form(fields, "Ask", {})))).toContain("not a question");
  });

  test("a field that would collect a secret is never asked, and a choice worded like one is asked without its typed answer", () => {
    for (const field of [
      { key: "api_key", type: "string" },
      { key: "q0", title: "GitHub token", type: "string" },
      { key: "q0", title: "Setup", description: "Paste your API key", type: "string" },
      { key: "access_token", type: "string" },
      { key: "q0", title: "Auth token", description: "Which token should I use?", type: "string" },
      { key: "q0", title: "Credentials", type: "string" },
      { key: "q0", title: "Please paste your token", type: "string" },
    ]) expect(why(planForm(form([field])))).toContain("looks like a secret");
    // Questions that only share letters or a word with a credential are questions.
    for (const field of [
      { key: "q0", title: "Tokenizer", description: "Which tokenizer?", type: "string", options: opts },
      { key: "q0", title: "Summary", description: "How many tokens should the summary be?", type: "integer" },
      { key: "q0", title: "Keys", description: "Which keyboard layout?", type: "string", options: opts },
      { key: "q0", title: "Secretary", description: "Who is the secretary?", type: "string" },
    ]) expect(planForm(form([field])).kind).toBe("ask");
    const choice = ask(planForm(form([{ key: "q0", title: "Token", description: "Which API token should I use?", type: "string", options: opts, custom: true }, { key: "q1", title: "Rotate secrets?", type: "boolean" }])));
    expect(choice.input.questions[0]!.question).toBe("Which API token should I use?");
    expect(bare(choice.answer({ behavior: "allow", updatedInput: { answers: { "Which API token should I use?": "Gamma" } } }))).toMatchObject({ kind: "cancel" });
    const single = ask(planForm(form([{ key: "q0", title: "Token", type: "string", options: opts, custom: true }])));
    expect(single.words).toBe(false);
  });
});

describe("what the card closes with, and words typed on a card of several questions", () => {
  const real = ask(planForm(form([
    { key: "q0", title: "Runtime", description: "Which runtime?", type: "string", options: [{ value: "Bun", label: "Bun" }, { value: "Node", label: "Node" }], custom: true },
    { key: "q1", title: "Goals", description: "What matters?", type: "multiselect", options: [{ value: "Fast", label: "Fast" }], custom: true },
  ], "Questions")));

  test("picks close the card in Claude's own words for an answered question, which the web and the phone read the answers from", () => {
    const out = real.answer({ behavior: "allow", updatedInput: { answers: { "Which runtime?": "Node", "What matters?": "Fast" } } });
    expect(out).toEqual({ kind: "reply", answer: { q0: "Node", q1: ["Fast"] }, said: `User has answered your questions: "Which runtime?"="Node", "What matters?"="Fast". You can now continue with the user's answers in mind.` });
  });

  test("an 'Other' typed on a card of several questions is each question's own words, not a decline of the whole form", () => {
    // What the web sends for a typed answer to several (Header: answer, joined by a blank line), which the daemon flattens to "  ·  ".
    for (const words of ["Runtime: Deno  ·  Goals: Fast, Small", "Runtime: Deno\n\nGoals: Fast, Small"]) {
      const out = real.answer({ behavior: "deny", message: `${OWN_WORDS_PREFIX}${words}` });
      expect(out).toMatchObject({ kind: "reply", answer: { q0: "Deno", q1: ["Fast", "Small"] } });
      expect((out as { said: string }).said).toContain('"Which runtime?"="Deno", "What matters?"="Fast, Small"');
    }
    // One question typed, the other picked on the card's own list.
    expect(real.answer({ behavior: "deny", message: `${OWN_WORDS_PREFIX}Runtime: Node  ·  Goals: Small` })).toMatchObject({ kind: "reply", answer: { q0: "Node", q1: ["Small"] } });
  });

  test("words with no field to hold them are passed on in a cancel, and the card says so", () => {
    const closed = ask(planForm(form([
      { key: "a", title: "A", description: "Which a?", type: "string", options: opts },
      { key: "b", title: "B", description: "Which b?", type: "string", options: opts },
    ])));
    const out = closed.answer({ behavior: "deny", message: `${OWN_WORDS_PREFIX}A: Gamma  ·  B: Alpha` });
    expect(out).toMatchObject({ kind: "cancel", said: `${OWN_WORDS_PREFIX}A: Gamma  ·  B: Alpha` });
    // Words that name no question at all.
    expect(closed.answer({ behavior: "deny", message: `${OWN_WORDS_PREFIX}neither` })).toMatchObject({ kind: "cancel", said: `${OWN_WORDS_PREFIX}neither` });
  });

  test("a dismissed card closes as dismissed", () => {
    expect(real.answer({ behavior: "allow" })).toMatchObject({ kind: "cancel", said: "The user dismissed the question." });
    expect(real.answer({ behavior: "deny", message: "The user dismissed the question." })).toMatchObject({ kind: "cancel", said: "The user dismissed the question." });
  });
});
