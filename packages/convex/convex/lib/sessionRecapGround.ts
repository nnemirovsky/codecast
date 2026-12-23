// "Since you looked": which of the model's bullets the recap keeps. The prompt
// asks for the same things in few words, and this file enforces them, because a
// prompt is a request and a prod row is the answer (31 ready rows: 18 had two
// bullets on one message, `changed` mostly repeated `did`, and bullets named the
// person they said was being waited on).
//
// A bullet stays when:
//   - its group is ours, its text is a plain line and one cited number is a
//     source it was shown (anything else drops);
//   - it does not say somebody is waiting on a person, whether it says "you"
//     (claimsWaitingOnPerson) or names them (namesWaitedOn, over the reader, the
//     session's owner and its team, from real records);
//   - it is not a `changed` bullet that says what a `did` bullet already says
//     (sameAsDid);
//   - its message is not already the source of another bullet: it takes the next
//     cited number that is free, and drops when there is none.
//
// No Convex imports: tests and the action both load this leaf.

import { parseJsonBlock } from "@codecast/shared/contracts/modelCall";
import { clipText } from "./wellFormed";

export const RECAP_GROUPS = ["did", "changed"] as const;
export type RecapGroup = (typeof RECAP_GROUPS)[number];

/** A bullet that passed grounding: `message_id` is the message it came from. */
export type RecapBullet = { group: RecapGroup; text: string; message_id: string; at: number; line?: number };

/** A numbered thing the model may cite, and the message it stands for. `numbered` says the number is a message's place in the window (and so worth showing); a summary's is only its place in the list. */
export type RecapSource = { line: number; id: string; at: number; numbered: boolean };

export const RECAP_BULLETS_PER_GROUP = 5;
const BULLET_CHARS = 200;

/** A bullet that says the person is being waited on: the open items say that, from real records, and the model does not. Narrow on purpose, so "fixed the pending migration" stays. */
const CLAIMS_WAITING = /\b(?:waiting\s+(?:for|on)\s+you(?:r)?|awaiting\s+(?:your|you)|needs?\s+your|for\s+you\s+to|your\s+(?:approval|input|decision))\b/i;
export const claimsWaitingOnPerson = (text: string): boolean => CLAIMS_WAITING.test(text);

// ---- Naming the person who is waited on -------------------------------------

/** How a bullet may refer to the reader without a name. */
const GENERIC_PEOPLE = ["the user", "the owner", "the reader", "the person", "the human"];

/** Who a recap's bullets may not say is waited on: the reader, the session's owner and the members of its team, as the records name them. */
export type RecapPerson = { name?: string | null; handle?: string | null };

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words a record answers to: its full name, its first name and its handle. A one-letter or empty piece is no name. */
export function personAliases(people: readonly RecapPerson[]): string[] {
  const out = new Set<string>();
  const add = (s: string | null | undefined) => {
    const word = (s ?? "").replace(/^@/, "").replace(/\s+/g, " ").trim();
    if (word.length >= 2) out.add(word);
  };
  for (const p of people) {
    add(p.name);
    add(p.name?.split(/\s+/)[0]);
    add(p.handle);
  }
  return [...out];
}

// What may follow the name for the phrase to be about the person: the end, a
// mark, a possessive, a function word or the thing asked of them. A name that is
// also an ordinary word ("grace period") is followed by a noun, and stays.
const AFTER_NAME = String.raw`(?=$|\s*[.,;:!?)\]"'\u2013\u2014-]|['\u2019]s\b|\s+(?:to|for|on|before|after|and|or|but|so|since|until|about|with|in|at|from|as|by|over|if|whether|that|when|which|what|how|why|who|has|had|have|is|was|will|can|could|should|would|may|decision|approval|input|review|sign-?off|go-?ahead|answer|reply|response|confirmation|feedback|permission|call|nod)\b)`;
const ASKED_OF = String.raw`(?:decision|approval|input|review|sign-?off|go-?ahead|answer|reply|response|confirmation|feedback|permission|call|nod)`;
const WAIT_VERB = String.raw`(?:waiting|waited|waits?|awaiting|awaited|awaits?|blocked|stalled|pending|depends?|depending|depended)`;
const NEED_VERB = String.raw`(?:needs?|needed|requires?|required|wants?|wanted|expects?|expected)`;
const ASK_VERB = String.raw`(?:asked|asks|asking|ask|requested|requests|pinged|pings|pinging|messaged|notified|flagged|escalated\s+to|handed(?:\s+off)?\s+to|deferred\s+to|left\s+(?:it|this|that|the\s+decision)\s+(?:for|to|with))`;

/** The patterns that say one of `names` is being waited on, each holding the name it found in the group `who`. Whole words only; the name alone never matches. */
function waitingPatterns(names: string): RegExp[] {
  const name = `(?<who>${names})${AFTER_NAME}`;
  const possessive = `(?<who>${names})(?:['\\u2019]s)?\\s+${ASKED_OF}\\b`;
  const flags = "gi";
  return [
    // waiting on / for / blocked on / pending on N
    new RegExp(String.raw`\b${WAIT_VERB}\s+(?:on|for|upon)\s+${name}`, flags),
    // waiting on an answer from N, pending approval from N, review by N
    new RegExp(String.raw`\b(?:${WAIT_VERB}|${NEED_VERB})\s+(?:(?:an?|the|some|more)\s+)?(?:\w+\s+){0,2}?${ASKED_OF}\s+(?:from|by|of)\s+${name}`, flags),
    // asked N for / to / whether ...
    new RegExp(String.raw`\b${ASK_VERB}\s+${name}`, flags),
    // needs N's decision, needed N to decide
    new RegExp(String.raw`\b${NEED_VERB}\s+(?<who>${names})(?:['\u2019]s)?\s+(?:${ASKED_OF}\b|to\b)`, flags),
    // N's decision is still needed, for N's review
    new RegExp(String.raw`\b${possessive}\s+(?:is|was|are|were)?\s*(?:still\s+)?(?:needed|required|pending|awaited|outstanding|open)\b`, flags),
    new RegExp(String.raw`\bfor\s+${possessive}`, flags),
    // remaining asks / open items for or with N
    new RegExp(String.raw`\b(?:asks?|items?|questions?|decisions?|approvals?|reviews?|requests?)\s+(?:for|from|with|on|to)\s+${name}`, flags),
  ];
}

/**
 * A matcher for the bullets that say one of these people (or "the user" and the
 * like) is being waited on or asked for something. A name is matched as it is
 * written when it opens with a capital (a first or full name), so "grace period"
 * is not Grace; a handle, which is lowercase, is matched in any case.
 */
export function waitedOnMatcher(people: readonly RecapPerson[]): (text: string) => boolean {
  const aliases = personAliases(people);
  const capitalised = new Set(aliases.filter((a) => /^\p{Lu}/u.test(a)));
  const anyCase = new Set([...aliases.filter((a) => !capitalised.has(a)), ...GENERIC_PEOPLE].map((a) => a.toLowerCase()));
  const names = [...new Set([...capitalised, ...anyCase])].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
  const found = (who: string) => capitalised.has(who) || anyCase.has(who.toLowerCase());
  const tests = waitingPatterns(names);
  return (text) => tests.some((re) => {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (found(m.groups?.who ?? "")) return true;
      if (m[0] === "") re.lastIndex++;
    }
    return false;
  });
}

// ---- A `changed` bullet that repeats a `did` bullet --------------------------

const STOP = new Set(("a an the to of in on at for from and or is are was were be been being now with by as it its that this then so all also into out up not no new again still just only about over than has had have will can")
  .split(" "));

/** Roughly one stem for a word and its other forms: tests/test, retries/retry, raised/raise, passing/pass. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length <= 3 || /^\d/.test(w)) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
      w = w.slice(0, -suffix.length);
      // capped, stopping: the doubled letter goes with the suffix (but not pass, fill, buzz).
      if ((suffix === "ing" || suffix === "ed") && /([^aeiouyslz])\1$/.test(w)) w = w.slice(0, -1);
      break;
    }
  }
  return w.length > 3 && w.endsWith("e") ? w.slice(0, -1) : w;
}

/** The words that carry a bullet's meaning: lower case, stemmed, without the little ones. Words, not letters: "sync" and "synced" are one word, "cap" and "capture" are two. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw || STOP.has(raw)) continue;
    out.add(stem(raw));
  }
  return out;
}

/** How much of `changed` is already said by `did`: the share of changed's content words that did also holds. 1 is "nothing new"; 0 is "nothing in common". It is not symmetric on purpose: a `changed` bullet that adds a fact to a `did` bullet is news, and the reverse is not. */
export function coverage(changed: string, did: string): number {
  const c = contentWords(changed);
  if (c.size === 0) return 0;
  const d = contentWords(did);
  let held = 0;
  for (const w of c) if (d.has(w)) held++;
  return held / c.size;
}

/** At or above this share of a `changed` bullet's words already in one `did` bullet, it says the same. Chosen on the cases in sessionRecaps.test.ts: rewordings of a did bullet land at 0.8 to 1, a bullet with a result or a number of its own at 0.2 to 0.5. */
export const SAME_AS_DID = 0.75;

/** Whether this `changed` bullet repeats one of the `did` bullets: at least two words of its own, and nearly all of them in that one bullet. */
export function sameAsDid(changed: string, did: readonly string[]): boolean {
  if (contentWords(changed).size < 2) return did.some((d) => d.toLowerCase() === changed.toLowerCase());
  return did.some((d) => coverage(changed, d) >= SAME_AS_DID);
}

// ---- Grounding -------------------------------------------------------------

/**
 * The bullets the model's reply holds that rest on a real message, under the
 * rules in this file's header. Its source is the first cited number that is a
 * source it was shown and whose message no kept bullet rests on. `did` bullets
 * are read before `changed` ones, so a message goes to what happened first.
 */
export function groundBullets(
  reply: string | null | undefined,
  sources: ReadonlyMap<number, RecapSource>,
  people: readonly RecapPerson[] = [],
): RecapBullet[] {
  const parsed = reply ? parseJsonBlock(reply) : null;
  const raw = Array.isArray((parsed as any)?.bullets) ? ((parsed as any).bullets as unknown[]) : [];
  const waitedOn = waitedOnMatcher(people);
  const out: RecapBullet[] = [];
  const perGroup: Record<string, number> = {};
  const seen = new Set<string>();
  const taken = new Set<string>();
  const did: string[] = [];
  const items = raw.map((item) => item as { group?: unknown; text?: unknown; lines?: unknown });
  for (const group of RECAP_GROUPS) {
    for (const b of items) {
      if (b.group !== group) continue;
      const text = typeof b.text === "string" ? b.text.replace(/\s+/g, " ").trim() : "";
      if (!text || !Array.isArray(b.lines) || claimsWaitingOnPerson(text) || waitedOn(text)) continue;
      const key = `${group}|${text.toLowerCase()}`;
      if (seen.has(key) || (perGroup[group] ?? 0) >= RECAP_BULLETS_PER_GROUP) continue;
      if (group === "changed" && sameAsDid(text, did)) continue;
      const source = b.lines
        .map((n) => (typeof n === "number" ? sources.get(n) : undefined))
        .find((s): s is RecapSource => !!s && !taken.has(s.id));
      if (!source) continue;
      seen.add(key);
      taken.add(source.id);
      perGroup[group] = (perGroup[group] ?? 0) + 1;
      if (group === "did") did.push(text);
      out.push({ group, text: clipText(text, BULLET_CHARS), message_id: source.id, at: source.at, ...(source.numbered ? { line: source.line } : {}) });
    }
  }
  return out;
}
