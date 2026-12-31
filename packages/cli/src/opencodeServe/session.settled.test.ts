// Who settled a prompt: the person's answer, or something else (Stop, a cancel at the server, an answer from elsewhere, the end
// of the session). The server is the fake 2.x one (testing/fakeServe.ts), held where a test needs an order that timing would
// otherwise decide. Nothing here ran against a real OpenCode.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import type { SdkPermissionRequest } from "../claudeSdk/protocol.js";
import { CLOSED_ANSWER_LOST } from "./formCard.js";
import { OpencodeServeSession } from "./session.js";
import { basicAuth } from "./serverRecord.js";
import { startFakeServe, type FakeServe } from "./testing/fakeServe.js";

const PW = "pw-for-tests";
const SES = "ses_test1";
let dir: string;
const fakes: FakeServe[] = [];
const sessions: OpencodeServeSession[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-settled-")); });
afterEach(async () => {
  for (const f of fakes) f.holdReplies = null;
  for (const s of sessions.splice(0)) await s.stop().catch(() => {});
  for (const f of fakes.splice(0)) f.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const serve = () => {
  const f = startFakeServe({ password: PW });
  f.sessions.set(SES, { id: SES, directory: "/work" });
  fakes.push(f);
  return f;
};

function open(f: FakeServe) {
  const spec: SdkLaunchSpec = { agent: "opencode", conversationId: "conv1", sessionId: SES, resume: true, cwd: "/work", executable: "opencode", args: [], env: {} };
  const events = { permissions: [] as SdkPermissionRequest[], settled: [] as Array<[string, string, string | undefined]>, told: [] as string[] };
  const session = new OpencodeServeSession(spec, { server: async () => ({ conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" }), dir, reconcileMs: 100, sendTimeoutMs: 400 });
  session.on("permission", (r) => events.permissions.push(r));
  session.on("permission_settled", (id, by, text) => events.settled.push([id, by, text]));
  session.on("result", (r) => { if (r.error) events.told.push(r.error.message); });
  sessions.push(session);
  return { session, events };
}

/** A reply that is on its way until `release` is called. */
const hold = (f: FakeServe) => {
  let release!: () => void;
  f.holdReplies = new Promise<void>((r) => { release = r; });
  return () => { f.holdReplies = null; release(); };
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PICK = { behavior: "allow" as const, updatedInput: { answers: { "Which runtime?": "Bun" } } };
const runtimeForm = (f: FakeServe) => f.askForm(SES, { title: "Questions", metadata: { kind: "question" }, fields: [{ key: "q0", title: "Runtime", description: "Which runtime?", type: "string", options: [{ value: "Bun", label: "Bun" }, { value: "Node", label: "Node" }] }] });

describe("a permission", () => {
  test("answered by the person is their answer, though the server's event reaches the host before its reply does", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    const p = f.askPermission(SES, { action: "bash", resources: ["rm -rf build"] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    const release = hold(f);
    expect(session.answer(p.id, { behavior: "allow" })).toBe(true);
    // The server took it and said so on the stream; its reply to the request is still on its way.
    await pollUntil(() => f.replies.length === 1, "the reply at the server");
    await pollUntil(() => events.settled.length === 1, "the event");
    expect(events.settled).toEqual([[p.id, "answer", undefined]]);
    release();
    await wait(200);
    expect(events.settled).toHaveLength(1);
  });

  test("withdrawn by OpenCode, or answered elsewhere, is an abort", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    const p = f.askPermission(SES, { action: "bash", resources: ["ls"] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    f.permissions.delete(p.id);
    f.publish("permission.replied", { sessionID: SES, requestID: p.id, reply: "once" });
    await pollUntil(() => events.settled.length === 1, "settled");
    expect(events.settled).toEqual([[p.id, "abort", undefined]]);
  });
});

describe("a form", () => {
  test("cancelled at the server while the person's reply is on its way is closed with no picks, and the reply finds it gone", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    const form = runtimeForm(f);
    await pollUntil(() => events.permissions.length === 1, "the card");
    const release = hold(f);
    expect(session.answer(form.id, PICK)).toBe(true);
    // The server cancels it (Stop, or the turn ended) before the reply gets there.
    f.forms.delete(form.id);
    f.publish("form.cancelled", { id: form.id, sessionID: SES });
    await pollUntil(() => events.settled.length === 1, "settled");
    expect(events.settled).toEqual([[form.id, "abort", undefined]]);
    release();
    await pollUntil(() => events.told.some((m) => m.includes("no longer open")), "the person told");
    expect(events.settled).toHaveLength(1);
    expect(f.formReplies).toEqual([]);
  });

  test("the end of the session while a reply is on its way closes it with no picks", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = runtimeForm(f);
    await pollUntil(() => events.permissions.length === 1, "the card");
    hold(f);
    expect(session.answer(form.id, PICK)).toBe(true);
    await session.stop();
    expect(events.settled).toEqual([[form.id, "abort", undefined]]);
  });

  test("whose answer did not arrive and which still stands gets its card again, with the first closed as lost", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = runtimeForm(f);
    await pollUntil(() => events.permissions.length === 1, "the card");
    f.failFormReplies = 1;
    expect(session.answer(form.id, PICK)).toBe(true);
    await pollUntil(() => events.settled.length === 1, "the first card closed");
    expect(events.settled).toEqual([[form.id, "abort", CLOSED_ANSWER_LOST]]);
    expect(events.permissions).toHaveLength(2);
    expect(events.told.some((m) => m.includes("did not reach OpenCode") && m.includes("new card"))).toBe(true);
    // The form was not settled: it can be answered, and that answer is taken.
    expect(session.pending).toHaveLength(1);
    expect(session.answer(form.id, PICK)).toBe(true);
    await pollUntil(() => f.formReplies.length === 1, "the answer at the server");
    await pollUntil(() => events.settled.length === 2, "settled by the answer");
    expect(events.settled[1]![1]).toBe("answer");
    expect(events.settled[1]![2]).toContain(`"Which runtime?"="Bun"`);
  });

  test("whose delivery failed while the server could not be asked claims nothing, and the next list decides", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = runtimeForm(f);
    await pollUntil(() => events.permissions.length === 1, "the card");
    f.failFormList = 1000; // no list can be read, by the answer's own check or by a look
    f.failFormReplies = 1;
    expect(session.answer(form.id, PICK)).toBe(true);
    await pollUntil(() => events.told.some((m) => m.includes("could not be checked")), "the person told");
    expect(events.told.some((m) => m.includes("answer it again"))).toBe(false);
    await wait(300);
    expect(events.settled).toEqual([]);
    expect(events.permissions).toHaveLength(1);
    // The list can be read again and the form stands: it gets its card again.
    f.failFormList = 0;
    await pollUntil(() => events.settled.length === 1, "the card closed");
    expect(events.settled).toEqual([[form.id, "abort", CLOSED_ANSWER_LOST]]);
    expect(events.permissions).toHaveLength(2);
  });

  test("whose delivery failed while the server could not be asked, and which is gone when it can, counts as taken", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = runtimeForm(f);
    await pollUntil(() => events.permissions.length === 1, "the card");
    f.failFormList = 1000;
    f.failFormReplies = 1;
    session.answer(form.id, PICK);
    await pollUntil(() => events.told.some((m) => m.includes("could not be checked")), "the person told");
    f.forms.delete(form.id);
    f.failFormList = 0;
    await pollUntil(() => events.settled.length === 1, "settled by the list");
    expect(events.settled[0]![1]).toBe("answer");
    expect(events.settled[0]![2]).toContain(`"Which runtime?"="Bun"`);
  });
});
