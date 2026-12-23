// Which bullets of the model's reply the recap keeps (lib/sessionRecapGround).
// Every name here is invented.
import { describe, expect, test } from "bun:test";
import { RECAP_BULLETS_PER_GROUP, coverage, groundBullets, personAliases, sameAsDid, waitedOnMatcher, type RecapSource } from "./sessionRecapGround";
import { recapModelError } from "./sessionRecap";

const sources = (n: number): Map<number, RecapSource> => new Map(Array.from({ length: n }, (_, i) => [i + 1, { line: i + 1, id: `m${i + 1}`, at: 100 + i, numbered: true }]));
const reply = (bullets: unknown[]) => JSON.stringify({ bullets });
const kept = (bullets: unknown[], n = 9, people: Parameters<typeof groundBullets>[2] = []) => groundBullets(reply(bullets), sources(n), people).map((b) => [b.group, b.text, b.message_id]);

describe("one message is the source of at most one bullet", () => {
  test("two bullets citing one message keep the first, over both groups", () => {
    expect(kept([
      { group: "did", text: "Raised the retry cap to 8", lines: [2] },
      { group: "did", text: "Reran the flaky suite", lines: [2] },
      { group: "changed", text: "Opened pull request 41 against main", lines: [2] },
    ])).toEqual([["did", "Raised the retry cap to 8", "m2"]]);
  });

  test("a taken message gives way to the next cited number that is free, and the bullet drops when there is none", () => {
    expect(kept([
      { group: "did", text: "Raised the retry cap to 8", lines: [2] },
      { group: "did", text: "Reran the flaky suite", lines: [2, 5] },
      { group: "changed", text: "Opened pull request 41 against main", lines: [2, 99, 5] },
      { group: "changed", text: "Bumped the version to 3.1", lines: [2] },
    ])).toEqual([
      ["did", "Raised the retry cap to 8", "m2"],
      ["did", "Reran the flaky suite", "m5"],
    ]);
  });

  test("a message a dropped bullet cited is still free", () => {
    expect(kept([
      { group: "did", text: "Waiting for you to approve the deploy", lines: [3] },
      { group: "changed", text: "Opened pull request 41 against main", lines: [3] },
    ])).toEqual([["changed", "Opened pull request 41 against main", "m3"]]);
  });

  test("did claims a message before changed does, whatever the order of the reply", () => {
    expect(kept([
      { group: "changed", text: "Opened pull request 41 against main", lines: [4] },
      { group: "did", text: "Raised the retry cap to 8", lines: [4] },
    ])).toEqual([["did", "Raised the retry cap to 8", "m4"]]);
  });
});

describe("a changed bullet that repeats a did bullet", () => {
  const did = "Raised the retry cap from 5 to 8, then ran the sync tests: all 41 pass";
  // The measure: the share of the changed bullet's content words (lower case, stemmed, small words out) that one did bullet holds.
  const repeats: Array<[string, number]> = [
    ["All 41 sync tests pass", 1],
    ["Retry cap is now 8 (was 5)", 1],
    ["Sync tests passed, 41 of 41", 0.75],
  ];
  const news: Array<[string, number]> = [
    ["Opened pull request 41 against main", 0.17],
    ["Config file sync.json gained a retry section", 0.2],
    ["Tests pass and a new lint rule fails the build", 0.2],
  ];
  test("a rewording scores 0.75 or more, a bullet with a fact of its own well under it", () => {
    for (const [text, floor] of repeats) expect(coverage(text, did)).toBeGreaterThanOrEqual(Math.min(floor, 0.75));
    for (const [text, ceiling] of news) expect(coverage(text, did)).toBeLessThanOrEqual(Math.max(ceiling, 0.5));
  });
  test("so the first are dropped and the second kept", () => {
    for (const [text] of repeats) expect(sameAsDid(text, [did])).toBe(true);
    for (const [text] of news) expect(sameAsDid(text, [did])).toBe(false);
  });
  test("it compares words, not letters", () => {
    expect(coverage("Capture the screen", "Raised the retry cap")).toBe(0);
    expect(coverage("Retries capped", "Raised the retry cap")).toBe(1);
    expect(sameAsDid("Edited sync.ts", ["Synced the docs"])).toBe(false);
  });
  test("it is not symmetric: a changed bullet that adds a fact to a did bullet is news", () => {
    expect(sameAsDid("Edited sync.ts to cap retries at 8 and updated the changelog", ["Edited sync.ts to cap retries"])).toBe(false);
    expect(sameAsDid("Edited sync.ts to cap retries", ["Edited sync.ts to cap retries at 8 and updated the changelog"])).toBe(true);
  });
  test("groundBullets drops it, and a did bullet is never compared with another did bullet", () => {
    expect(kept([
      { group: "did", text: did, lines: [2] },
      { group: "did", text: "Raised the retry cap from 5 to 8", lines: [3] },
      { group: "changed", text: "All 41 sync tests pass", lines: [4] },
      { group: "changed", text: "Opened pull request 41 against main", lines: [5] },
    ]).map((r) => r[1])).toEqual([did, "Raised the retry cap from 5 to 8", "Opened pull request 41 against main"]);
  });
  test("a repeat does not take its message from the bullet after it", () => {
    expect(kept([
      { group: "changed", text: "All 41 sync tests pass", lines: [4] },
      { group: "did", text: did, lines: [2] },
      { group: "changed", text: "Opened pull request 41 against main", lines: [4] },
    ])).toEqual([["did", did, "m2"], ["changed", "Opened pull request 41 against main", "m4"]]);
  });
});

describe("a bullet that says somebody is waited on, by name", () => {
  const people = [{ name: "Quinn Marlowe", handle: "qmarlowe" }, { name: "Grace Hale", handle: "grace" }, { name: "Mark Ito" }];
  const waits = waitedOnMatcher(people);
  test("the phrases that name them are dropped", () => {
    for (const text of [
      "Remaining asks waiting on Quinn",
      "Asked Quinn Marlowe for a merge decision",
      "Needed Quinn's decision on the merge",
      "Needs Grace Hale to approve the plan",
      "Pending approval from qmarlowe",
      "Left the review for Mark's sign-off",
      "Waiting on Mark.",
      "Asked the user for confirmation",
      "Needs the owner's input before merging",
      "Blocked on the reader to pick a database",
      "Waiting for the person to reply",
      "Awaiting an answer from the human",
    ]) expect([text, waits(text)]).toEqual([text, true]);
  });
  test("plain work stays, whoever it mentions", () => {
    for (const text of [
      "Waited for the build",
      "Asked the API for a page",
      "Fixed the pending migration",
      "Quinn merged the pull request",
      "Mark the migration as done",
      "Marked the flaky test as skipped",
      "Pulled Grace Hale's branch and rebased it",
      "Waiting on the grace period to end",
      "Rolled back the user table migration",
      "Asked the model for a summary",
    ]) expect([text, waits(text)]).toEqual([text, false]);
  });
  test("a name that is also a word is matched as written, a handle in any case", () => {
    expect(waits("waiting on mark")).toBe(false);
    expect(waits("Waiting on Mark to merge")).toBe(true);
    expect(waits("waiting on grace to review")).toBe(true);
    expect(waits("Waiting on the grace period")).toBe(false);
  });
  test("a name is whole words only", () => {
    expect(waitedOnMatcher([{ name: "Al Ray" }])("Waiting on Alpha to finish")).toBe(false);
    expect(waitedOnMatcher([{ name: "Al Ray" }])("Waiting on Al to finish")).toBe(true);
  });
  test("aliases are the full name, the first name and the handle, and a one-letter piece is none", () => {
    expect(personAliases([{ name: "Quinn Marlowe", handle: "@qmarlowe" }, { name: "J", handle: null }, {}]).sort()).toEqual(["Quinn", "Quinn Marlowe", "qmarlowe"].sort());
  });
  test("groundBullets applies it, and a dropped bullet frees its message", () => {
    expect(kept([
      { group: "did", text: "Asked Quinn Marlowe for a merge decision", lines: [2] },
      { group: "did", text: "Merged the retry change", lines: [2] },
      { group: "changed", text: "Remaining asks waiting on Quinn", lines: [3] },
    ], 9, people)).toEqual([["did", "Merged the retry change", "m2"]]);
  });
});

describe("the rest of grounding is as it was", () => {
  test("a group of ours, a plain line, a shown number, a cap per group, no repeat", () => {
    const many = Array.from({ length: RECAP_BULLETS_PER_GROUP + 2 }, (_, i) => ({ group: "did", text: `Step number ${i} done`, lines: [i + 1] }));
    expect(kept([...many, { group: "waiting", text: "x", lines: [9] }, { group: "did", text: "", lines: [9] }, { group: "did", text: "Unsourced", lines: [] }, { group: "did", text: "Step number 0 done", lines: [9] }]).length).toBe(RECAP_BULLETS_PER_GROUP);
    expect(groundBullets("not json", sources(3))).toEqual([]);
    expect(groundBullets(null, sources(3))).toEqual([]);
  });
});

describe("why a model call gave no note", () => {
  const cases: Array<[string | undefined, string]> = [
    ["the model API answered 402: Your credit balance is too low to access the API", "BILLING"],
    ["the model API answered 400: Your credit balance is too low", "BILLING"],
    ["the model API answered 429: usage limit reached for this month", "BILLING"],
    ["the model API answered 429: slow down", "RATE_LIMITED"],
    ["the model API answered 529: Overloaded", "RATE_LIMITED"],
    ["the model call timed out", "TIMEOUT"],
    ["the model gave no answer (stopped: end_turn)", "REFUSED"],
    ["the model gave no answer (stopped: refusal)", "REFUSED"],
    ["Anthropic is not covered by the agreement with this team", "REFUSED"],
    ["the model call failed", "MODEL_FAILED"],
    ["the model API answered 500", "MODEL_FAILED"],
    ["the model API answered 400: messages: text content blocks must be non-empty", "MODEL_FAILED"],
    [undefined, "MODEL_FAILED"],
  ];
  test.each(cases)("%s is %s", (error, code) => {
    expect(recapModelError(error).code).toBe(code);
  });
  test("the detail is clipped and holds no key or bearer token", () => {
    // Built at run time: a key-shaped literal in a fixture is a leak waiting to happen.
    const key = ["sk", "ant", "x".repeat(24)].join("-");
    const { detail } = recapModelError(`the model API answered 401: invalid x-api-key ${key} Authorization: Bearer abc123def456 ${"y".repeat(400)}`);
    expect(detail).not.toContain(key);
    expect(detail.toLowerCase()).not.toContain("abc123def456");
    expect(detail).toContain("[redacted]");
    expect(detail.length).toBeLessThanOrEqual(200);
  });
});
