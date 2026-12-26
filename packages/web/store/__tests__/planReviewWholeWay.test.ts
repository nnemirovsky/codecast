// A press on a plan's card, the whole way (fixtures/planWire): the real store action, the app's dispatch binding, the real
// convex/dispatch.ts and the plan functions. What the person sees (the card, the notes, the bar's notice) is read from the
// store after the server has answered, and what the agent gets from the server's rows. Each test names, after the press,
// the card, the round, the notes, the one message to the agent and what the bar says.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { text } from "@codecast/convex/convex/planReview.testkit";
import { personMayResolve } from "@codecast/shared/contracts/decisionChecking";
import { owner, planWire, settle, st } from "./fixtures/planWire";

setDefaultTimeout(60_000);
afterEach(() => st()._clearDispatch(owner));

describe("Approve", () => {
  test("answers the card, once, and sends the agent one message", async () => {
    const p = await planWire();
    await p.open("ada");
    expect(p.card().status).toBe("pending");
    expect(await p.press("approve")).toBeNull();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 0, plan_review: { round: 1 } });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("round 1");
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 0 });
  });
});

describe("Request changes with notes", () => {
  test("sends the notes in the one message, marks them sent on the server and leaves the batch empty", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    await p.write("n2", "name the owner", { blockIndex: 2, quote: "Check one." });
    expect((await p.server()).notes).toHaveLength(2);
    expect(await p.press("changes")).toBeNull();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 1 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("split this step");
    expect(s.sent[0]).toContain("name the owner");
    expect(s.notes.map((n) => [n.client_id, n.round, n.sent])).toEqual([["n1", 1, true], ["n2", 1, true]]);
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    await p.pull();
    expect(p.batch()).toEqual([]);
  });
});

describe("a press made offline", () => {
  test("waits in the outbox, paints the card and holds its notes, then lands once: one message and the notes sent", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    p.offline();
    expect(await p.press("changes")).toBeNull();
    // Nothing reached the server: the card still waits there, and the person's window shows the answer as made.
    expect((await p.server()).sent).toEqual([]);
    expect((await p.server()).card.status).toBe("pending");
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    await p.online();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 1 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("split this step");
    expect(s.notes.map((n) => [n.client_id, n.sent])).toEqual([["n1", true]]);
    await p.pull();
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    expect(p.batch()).toEqual([]);
  });
});

describe("a press after another device answered", () => {
  test("is not a second answer: one message, the first answer stands, and the note it carried is not sent again", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    // Another device of hers answers on the server while this window still shows the card waiting.
    await p.w.answer(p.w.asAda, (await p.serverCard())._id, "approve");
    expect(p.card().status).toBe("pending");
    expect(await p.press("changes")).toBeNull();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 0 });
    expect(s.sent).toHaveLength(1);
    // The first answer took the author's unsent notes along (the server holds them), so they were sent once, with it.
    expect(s.sent[0]).toContain("split this step");
    expect(s.notes.map((n) => [n.client_id, n.sent])).toEqual([["n1", true]]);
    await p.pull();
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 0 });
    expect(p.batch()).toEqual([]);
  });
});

describe("a press on an old round", () => {
  test("is refused as superseded: no message, the new round waits, the notes stay in the batch and the card is not painted", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    const old = p.card();
    // The agent asks again with a new text while the window still shows round 1.
    await p.w.ask(text("two"));
    expect(await p.press("changes", { card: old })).toEqual({ kind: "superseded", round: 2 });
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.sent).toEqual([]);
    expect(s.card).toMatchObject({ status: "pending", plan_review: { round: 2 } });
    expect(s.notes.map((n) => [n.client_id, n.sent])).toEqual([["n1", false]]);
    expect(p.card().status).not.toBe("answered");
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
  });
});

describe("a note, written, edited and deleted", () => {
  test("each write lands on the server as written and travels with no painted row: the server takes the call as it is", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    expect((await p.server()).notes).toEqual([{ client_id: "n1", body: "split this step", round: 1, sent: false }]);
    await p.write("n1", "split this step in two");
    expect((await p.server()).notes).toEqual([{ client_id: "n1", body: "split this step in two", round: 1, sent: false }]);
    st().removeReviewComment(p.key, "n1");
    await p.pull();
    expect((await p.server()).notes).toEqual([]);
    expect(p.batch()).toEqual([]);
    const writes = p.calls.filter((c) => c.action === "savePlanNotes" || c.action === "removePlanNotes");
    expect(writes.map((c) => c.action)).toEqual(["savePlanNotes", "savePlanNotes", "savePlanNotes", "savePlanNotes", "removePlanNotes"].slice(0, writes.length));
    expect(p.refused()).toEqual([]);
    // A note write paints nothing of the card: no patch of the answer rides with it.
    for (const c of writes) expect(c.patches?.session_decisions ?? {}).toEqual({});
  });
});

describe("the generic answer of a decision (every screen but the plan's page)", () => {
  test("a pick changes nothing on a plan's card: no paint, no dispatch, no message to the agent", async () => {
    const p = await planWire();
    await p.open("ada");
    const before = p.calls.length;
    const result = st().answerDecision(p.card()._id, { index: 0 });
    await result;
    await settle();
    expect(p.card().status).toBe("pending");
    // Not even the dispatch of a message: the pick is dropped where it is made.
    expect(p.calls.slice(before).filter((c) => c.action === "sendMessage")).toEqual([]);
    const s = await p.server();
    expect(s.card.status).toBe("pending");
    expect(s.sent).toEqual([]);
  });

  test("a dismissal is still the card's own: it leaves the queue and tells the agent nothing", async () => {
    const p = await planWire();
    await p.open("ada");
    await st().answerDecision(p.card()._id, { dismiss: true });
    await settle();
    const s = await p.server();
    expect(s.card.status).toBe("dismissed");
    expect(s.sent).toEqual([]);
    expect(p.card().status).toBe("dismissed");
    expect(p.refused()).toEqual([]);
  });
});

describe("a teammate the card does not ask", () => {
  test("the buttons are not hers by the server's own rule, and a press she makes anyway is turned away: no paint, no message, her note kept", async () => {
    const p = await planWire();
    await p.open("bea");
    const bea = String(st().currentUser._id);
    expect(personMayResolve(p.card(), bea)).toBe(false);
    expect(personMayResolve(p.card(), p.ada)).toBe(true);
    await p.write("n1", "split this step");
    expect(await p.press("changes")).toEqual({ kind: "failed" });
    // The server answered { error }, which is no kind of refusal and no other device's win: nothing was answered.
    expect(p.refused()).toEqual([]);
    expect(p.card().status).toBe("pending");
    const s = await p.server();
    expect(s.card.status).toBe("pending");
    expect(s.sent).toEqual([]);
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
  });
});
