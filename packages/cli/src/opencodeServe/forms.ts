// OpenCode asks a person through forms (`form.created`): its question tool, MCP sign-in steps. A form that can be put on
// the card codecast already has for a question (AskUserQuestion: questions with options, answered by picks or by words)
// is shown there, and the answer goes back in the form's own types. A form with a field that cannot be shown honestly is
// cancelled, with words that say why, so its asker is told and the person sees it.
//
// The shape is read from OpenCode 2.5.1's schema (schema/src/form.ts): string (optionally with options and `custom`),
// number, integer, boolean, multiselect and external fields, each with `required`, `hidden`, `default` and `when`.
// Its question tool's form is read from the ACP client (cli-rs/crates/acp: tests/acp/elicitation.rs, src/elicitation.rs):
// title "Questions", `metadata.kind` "question", one field per question (`q0`, `q1`), whose `title` is the short header and
// `description` the question; a `string` field with options, or a `multiselect`, and `custom: true` when words are an
// answer too (a string's own words replace the pick, a multiselect's join its picks). That client shows only the kinds
// "question" and "websearch.provider", and never a field that would collect a secret; so does this.

import type { SdkPermissionAnswer } from "../claudeSdk/protocol.js";
import { OWN_WORDS_PREFIX } from "../claudeSdk/pollAnswer.js";
import type { FormAnswerValue, FormInfo } from "./api.js";

export const FORM_TOOL = "AskUserQuestion";

export interface FormQuestion {
  question: string;
  /** The field's short title, when the question itself is its description. */
  header?: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
}

export type FormOutcome = { kind: "reply"; answer: Record<string, FormAnswerValue> } | { kind: "cancel"; message: string };

export type FormPlan =
  /** Shown on the question card; `answer` turns the person's answer into what goes back to the server. */
  | { kind: "ask"; input: { questions: FormQuestion[] }; answer: (a: SdkPermissionAnswer) => FormOutcome; words: boolean }
  /** Cannot be shown honestly: cancelled with `why`, which the asker and the person read. */
  | { kind: "cancel"; why: string };

type Field = Record<string, unknown>;
type Choice = { label: string; value: string | number | boolean; description?: string };

interface Item {
  key: string;
  question: string;
  required: boolean;
  /** "choice": one of `choices`. "multi": several of them. "text": the person's words, as a string, number or integer. */
  kind: "choice" | "multi" | "text";
  choices: Choice[];
  /** The person's own words are an answer too (a field marked `custom`, or one with no options). */
  words: boolean;
  type: string;
  field: Field;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

const cancel = (why: string): FormPlan => ({ kind: "cancel", why });

/** What the ACP client reads as a field that collects a secret (elicitation.rs CREDENTIAL). */
const CREDENTIAL = /password|passphrase|secret|token|api[_ -]?key|credential|private[_ -]?key/i;
const KINDS = new Set(["question", "websearch.provider"]);

/** What a form needs, as a card, or why it cannot have one. */
export function planForm(form: FormInfo): FormPlan {
  const kind = typeof form.metadata?.kind === "string" ? form.metadata.kind : "";
  if (!KINDS.has(kind)) return cancel(`it is a ${kind ? `"${kind}" ` : ""}step of OpenCode's own (a sign-in or a setup), not a question`);
  const fixed: Record<string, FormAnswerValue> = {};
  const items: Item[] = [];
  const names = new Set<string>();
  for (const f of form.fields) {
    const key = str(f.key);
    const type = str(f.type);
    const label = str(f.title) ?? str(f.description) ?? key ?? "";
    // The question tool's title is a header and its description the question.
    const asked = kind === "question" && str(f.title) && str(f.description) ? str(f.description)! : label;
    if (!key || !type) return cancel("a field of it has no name or type");
    if (type === "external") return cancel(`it needs a step outside codecast (${label}${str(f.url) ? `, at ${str(f.url)}` : ""})`);
    if (Array.isArray(f.when) && f.when.length) return cancel(`"${label}" appears only for some earlier answers, which this question card cannot follow`);
    if (f.hidden === true) {
      if (f.default === undefined) return cancel(`"${label}" is a hidden field with no default value`);
      fixed[key] = f.default as FormAnswerValue;
      continue;
    }
    let question = asked;
    for (let n = 2; names.has(question); n++) question = `${asked} (${n})`;
    names.add(question);
    const required = f.required === true;
    const options = Array.isArray(f.options) ? (f.options as Field[]) : [];
    const choices: Choice[] = options.flatMap((o) => (str(o.label) && typeof o.value === "string" ? [{ label: str(o.label)!, value: o.value, ...(str(o.description) ? { description: str(o.description) } : {}) }] : []));
    if (choices.length !== options.length) return cancel(`"${label}" has an option without a label or value`);
    if (new Set(choices.map((c) => c.label)).size !== choices.length) return cancel(`"${label}" has two options with the same label`);
    // A choice cannot carry a secret, so one worded like it is still asked, without its typed answer. Anything else worded like one is not asked.
    const select = (type === "string" || type === "multiselect") && choices.length > 0;
    const secret = type !== "boolean" && [str(f.key), str(f.title), str(f.description), ...choices.map((c) => c.label)].some((t) => t && CREDENTIAL.test(t));
    if (secret && !select) return cancel(`"${label}" asks for something that looks like a secret, which codecast never collects`);
    const custom = f.custom === true && !secret;
    if (type === "boolean") {
      items.push({ key, question, required, kind: "choice", choices: [{ label: "Yes", value: true }, { label: "No", value: false }], words: false, type, field: f });
    } else if (type === "multiselect") {
      if (!choices.length) return cancel(`"${label}" is a list to pick from with no options`);
      if (choices.some((c) => c.label.includes(", "))) return cancel(`"${label}" has an option whose label contains a comma, so several picks could not be told apart`);
      items.push({ key, question, required, kind: "multi", choices, words: custom, type, field: f });
    } else if (type === "string" || type === "number" || type === "integer") {
      items.push({ key, question, required, kind: choices.length ? "choice" : "text", choices, words: !choices.length || custom, type, field: f });
    } else {
      return cancel(`it has a field of a kind (${type}) this question card does not know`);
    }
  }
  if (!items.length) return cancel("it asks nothing a person can answer");
  const wordsOnly = items.filter((i) => i.kind === "text");
  if (wordsOnly.length && items.length > 1) return cancel("it mixes questions to pick from with one to answer in words, and the card takes words only as the answer to a whole form");
  const input = {
    questions: items.map((i): FormQuestion => ({
      question: i.question,
      ...(i.question !== str(i.field.title) && str(i.field.title) ? { header: str(i.field.title) } : {}),
      multiSelect: i.kind === "multi",
      options: i.choices.map((c) => ({ label: c.label, ...(c.description ? { description: c.description } : {}) })),
    })),
  };
  return { kind: "ask", input, answer: (a) => answerOf(items, fixed, a), words: items.length === 1 && items[0]!.words };
}

const dismissed = (): FormOutcome => ({ kind: "cancel", message: "The user dismissed the question without answering it." });

/** A typed answer of a words-only or custom field, in the field's own type, or why it is not one. */
function typed(item: Item, text: string): { value: FormAnswerValue } | { why: string } {
  if (item.type === "number" || item.type === "integer") {
    const n = Number(text);
    if (!text.trim() || !Number.isFinite(n)) return { why: `"${text}" is not a number` };
    if (item.type === "integer" && !Number.isInteger(n)) return { why: `"${text}" is not a whole number` };
    return { value: n };
  }
  return { value: text };
}

function answerOf(items: Item[], fixed: Record<string, FormAnswerValue>, a: SdkPermissionAnswer): FormOutcome {
  if (a.behavior === "deny") {
    // The person typed instead of picking. In a form that is one words question (or a pick-or-words one), those words are the answer.
    const words = a.message.startsWith(OWN_WORDS_PREFIX) ? a.message.slice(OWN_WORDS_PREFIX.length).trim() : null;
    const only = items.length === 1 ? items[0]! : null;
    if (words && only?.words) {
      const t = typed(only, words);
      if ("why" in t) return { kind: "cancel", message: `The user answered in their own words, and ${t.why}: ${words}` };
      return { kind: "reply", answer: { ...fixed, [only.key]: only.kind === "multi" ? [String(t.value)] : t.value } };
    }
    return { kind: "cancel", message: a.message };
  }
  const given = (a.updatedInput as { answers?: Record<string, unknown> } | undefined)?.answers;
  if (!given || typeof given !== "object") return dismissed();
  const answer: Record<string, FormAnswerValue> = { ...fixed };
  const missing: string[] = [];
  for (const item of items) {
    const raw = given[item.question];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      if (item.required) missing.push(item.question);
      continue;
    }
    const pick = (label: string): Choice["value"] | undefined => item.choices.find((c) => c.label === label)?.value;
    if (item.kind === "multi") {
      const labels = text.split(", ").map((s) => s.trim()).filter(Boolean);
      const values: string[] = [];
      for (const label of labels) {
        const v = pick(label);
        if (typeof v === "string") values.push(v);
        else if (item.words) values.push(label);
        else return { kind: "cancel", message: `"${label}" is not one of the options of "${item.question}"` };
      }
      answer[item.key] = values;
    } else if (item.kind === "choice") {
      const v = pick(text);
      if (v !== undefined) answer[item.key] = v;
      else if (item.words) {
        const t = typed(item, text);
        if ("why" in t) return { kind: "cancel", message: `${t.why} (${item.question})` };
        answer[item.key] = t.value;
      } else return { kind: "cancel", message: `"${text}" is not one of the options of "${item.question}"` };
    } else {
      const t = typed(item, text);
      if ("why" in t) return { kind: "cancel", message: `${t.why} (${item.question})` };
      answer[item.key] = t.value;
    }
  }
  if (missing.length) return { kind: "cancel", message: `No answer was given to: ${missing.join(", ")}` };
  return { kind: "reply", answer };
}
