// A no-terminal OpenCode session against the fake 2.x server (testing/fakeServe.ts, a real listener). Nothing here ran
// against a real OpenCode: the fake is written from the 2.5.1 source, and says which behaviors it copies.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import type { SdkPermissionRequest, SdkTurnError } from "../claudeSdk/protocol.js";
import { OpencodeRefusedError, OpencodeSendUnknownError, OpencodeServeSession, type OpencodeSessionOptions } from "./session.js";
import { basicAuth } from "./serverRecord.js";
import { sentAs } from "./ledger.js";
import { startFakeServe, type FakeServe } from "./testing/fakeServe.js";

const PW = "pw-for-tests";
const SES = "ses_test1";
let dir: string;
let fakes: FakeServe[] = [];
let sessions: OpencodeServeSession[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-session-")); });
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.stop().catch(() => {});
  for (const f of fakes.splice(0)) f.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const serve = (opts: Partial<Parameters<typeof startFakeServe>[0]> = {}) => {
  const f = startFakeServe({ password: PW, ...opts });
  f.sessions.set(SES, { id: SES, directory: "/work" });
  fakes.push(f);
  return f;
};

const specOf = (args: string[] = []): SdkLaunchSpec => ({ agent: "opencode", conversationId: "conv1", sessionId: SES, resume: true, cwd: "/work", executable: "opencode", args, env: {} });

function open(f: FakeServe | (() => FakeServe), args: string[] = [], extra: Partial<OpencodeSessionOptions> = {}) {
  const left: string[] = [];
  const events = { permissions: [] as SdkPermissionRequest[], settled: [] as Array<[string, string]>, results: [] as Array<{ subtype: string; isError: boolean; text: string | null; error: SdkTurnError | null }>, statuses: [] as string[] };
  const session = new OpencodeServeSession(specOf(args), {
    server: async () => { const s = typeof f === "function" ? f() : f; return { conn: { baseUrl: s.url, auth: basicAuth(PW) }, key: "machine" }; },
    leave: async () => { left.push("left"); },
    dir,
    reconcileMs: 100,
    sendTimeoutMs: 400,
    ...extra,
  });
  session.on("permission", (r) => events.permissions.push(r));
  session.on("permission_settled", (id, by) => events.settled.push([id, by]));
  session.on("result", (r) => events.results.push(r));
  session.on("status", (s) => events.statuses.push(s));
  sessions.push(session);
  return { session, events, left };
}

const prompts = (f: FakeServe) => f.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt"));

describe("starting", () => {
  test("comes up idle on a session the server holds, and says what it runs", async () => {
    const f = serve();
    const { session } = open(f, ["-m", "anthropic/claude-x", "--auto"]);
    const init = await session.ready;
    expect(session.status).toBe("idle");
    expect(init.version).toBe("2.5.1");
    expect(init.model).toBe("anthropic/claude-x");
    expect(init.permissionMode).toBe("bypassPermissions");
    expect(session.activity?.sessionBoundary).toBe(true);
  });

  test("a session the server does not hold is a failed start, with the id named", async () => {
    const f = serve();
    f.sessions.clear();
    const { session } = open(f);
    await expect(session.ready).rejects.toThrow("does not hold session ses_test1");
    expect(session.status).toBe("stopped");
  });

  test("a server that cannot be reached is a failed start", async () => {
    const { session } = open(() => { throw new Error("the OpenCode server did not start: nothing listening"); });
    await expect(session.ready).rejects.toThrow("did not start");
  });
});

describe("sending", () => {
  test("a message goes under an id of OpenCode's shape, written before it is sent, and the turn follows the events", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const id = await session.sendMessage("m1", "hello");
    expect(id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(sentAs(SES, "m1", dir)).toBe(id);
    expect(f.messages.map((m) => [m.id, m.text])).toEqual([[id, "hello"]]);
    expect(prompts(f)[0]!.body).toEqual({ id, text: "hello", delivery: "queue" });
    await pollUntil(() => session.status === "working", "working");
    f.endTurn(SES);
    await pollUntil(() => session.status === "idle", "idle");
    expect(events.results).toEqual([{ subtype: "success", isError: false, text: null, error: null }]);
  });

  test("the same message sent again is one message, and the server is not asked twice", async () => {
    const f = serve();
    const { session } = open(f);
    await session.ready;
    const a = await session.sendMessage("m1", "hello");
    const b = await session.sendMessage("m1", "hello");
    expect(b).toBe(a);
    expect(f.messages).toHaveLength(1);
    expect(prompts(f)).toHaveLength(1);
  });

  test("an answer that never came is settled by asking, and the message is not sent again", async () => {
    const f = serve();
    f.loseNextAnswers = 1;
    const { session } = open(f);
    await session.ready;
    const id = await session.sendMessage("m1", "hello");
    expect(prompts(f)).toHaveLength(1);
    expect(f.messages.map((m) => m.id)).toEqual([id]);
  });

  test("when nothing can say whether it arrived, it is unknown and nothing is sent again", async () => {
    const f = serve();
    f.loseNextAnswers = 1;
    let up = true;
    const { session } = open(() => { if (!up) throw new Error("server is down"); return f; }, [], { storeHas: async () => null });
    await session.ready;
    // The server dies with the answer in flight: the lookup cannot be made.
    const sending = session.sendMessage("m1", "hello");
    await pollUntil(() => prompts(f).length === 1, "the prompt reached the server");
    up = false;
    f.stop();
    await expect(sending).rejects.toBeInstanceOf(OpencodeSendUnknownError);
    await expect(session.sendMessage("m1", "hello")).rejects.toBeInstanceOf(OpencodeSendUnknownError);
    expect(prompts(f)).toHaveLength(1);
  });

  test("the store settles what the server cannot", async () => {
    const f = serve();
    f.loseNextAnswers = 1;
    let up = true;
    const { session } = open(() => { if (!up) throw new Error("server is down"); return f; }, [], { storeHas: async () => true });
    await session.ready;
    const sending = session.sendMessage("m1", "hello");
    await pollUntil(() => prompts(f).length === 1, "the prompt reached the server");
    up = false;
    f.stop();
    expect(await sending).toBe(sentAs(SES, "m1", dir)!);
  });

  test("a message the server never took is sent once more under the same id, and is one message", async () => {
    const f = serve();
    f.failNextBefore = 1;
    const { session } = open(f);
    await session.ready;
    await expect(session.sendMessage("m1", "hello")).rejects.toBeInstanceOf(OpencodeSendUnknownError);
    expect(f.messages).toHaveLength(0);
    const id = await session.sendMessage("m1", "hello");
    expect(f.messages.map((m) => m.id)).toEqual([id]);
    expect(new Set(prompts(f).map((p) => p.body.id))).toEqual(new Set([id]));
  });

  test("a definite no is a refusal that is not retried by the session", async () => {
    const f = serve();
    f.refuseNext = { status: 400, tag: "InvalidRequestError" };
    const { session } = open(f);
    await session.ready;
    await expect(session.sendMessage("m1", "hello")).rejects.toBeInstanceOf(OpencodeRefusedError);
    expect(prompts(f)).toHaveLength(1);
  });

  test("a command the server cannot run is refused by name before anything is sent", async () => {
    const f = serve();
    const { session } = open(f);
    await session.ready;
    await expect(session.sendMessage("m1", "/undo")).rejects.toThrow("/undo does not work in a session without a terminal yet");
    expect(prompts(f)).toHaveLength(0);
    // Text that only looks like one goes through.
    await session.sendMessage("m2", "/etc/hosts has the wrong entry");
    expect(prompts(f)).toHaveLength(1);
  });
});

describe("permission requests", () => {
  test("a request opens a card, the person's answer goes back once, and a second answer is not pending", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const p = f.askPermission(SES, { action: "bash", resources: ["rm -rf build"] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    expect(events.permissions[0]).toMatchObject({ requestId: p.id, toolName: "bash", input: { resources: ["rm -rf build"] } });
    expect(session.status).toBe("needs_input");
    expect(session.answer(p.id, { behavior: "allow" })).toBe(true);
    expect(session.answer(p.id, { behavior: "allow" })).toBe(false);
    await pollUntil(() => events.settled.length === 1, "settled");
    expect(f.replies).toEqual([{ sessionID: SES, requestID: p.id, decision: "once" }]);
    expect(events.settled).toEqual([[p.id, "answer"]]);
    expect(session.answer(p.id, { behavior: "allow" })).toBe(false);
    expect(f.replies).toHaveLength(1);
  });

  test("a remembered allow is always, a deny is reject with the person's words", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const a = f.askPermission(SES, { action: "edit", resources: ["a.ts"] });
    const b = f.askPermission(SES, { action: "bash", resources: ["ls"] });
    await pollUntil(() => events.permissions.length === 2, "two cards");
    session.answer(a.id, { behavior: "allow", updatedPermissions: [{ type: "addRules" } as never] });
    session.answer(b.id, { behavior: "deny", message: "not now" });
    await pollUntil(() => f.replies.length === 2, "two replies");
    expect(f.replies.map((r) => r.decision).sort()).toEqual(["always", "reject"]);
    expect(f.requests.find((r) => r.path.endsWith(`${b.id}/reply`))!.body).toEqual({ decision: "reject", message: "not now" });
  });

  test("an answer that comes after the request is gone is not delivered, and says so", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const p = f.askPermission(SES, { action: "bash", resources: ["ls"] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    // Answered somewhere else (another client), then ours arrives late.
    f.permissions.delete(p.id);
    f.publish("permission.replied", { sessionID: SES, requestID: p.id, reply: "once" });
    await pollUntil(() => events.settled.length === 1, "settled by the server");
    expect(events.settled[0]).toEqual([p.id, "abort"]);
    expect(session.answer(p.id, { behavior: "allow" })).toBe(false);
    expect(f.replies).toEqual([]);
  });

  test("the server's own list catches a request whose event was missed", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    f.dropStreams();
    const p = { id: "per_missed", sessionID: SES, action: "bash", resources: ["ls"] };
    f.permissions.set(p.id, p); // no event is published: the stream was down
    await pollUntil(() => events.permissions.length === 1, "found by the list");
    expect(session.pending.map((r) => r.requestId)).toEqual(["per_missed"]);
  });

  test("--auto answers once to what is not required, and a required request still opens a card", async () => {
    const f = serve();
    const { session, events } = open(f, ["--auto"]);
    await session.ready;
    f.askPermission(SES, { action: "bash", resources: ["ls"] });
    const hard = f.askPermission(SES, { action: "external_directory", resources: ["/etc"], metadata: { required: true } });
    await pollUntil(() => events.permissions.length === 1 && f.replies.length === 1, "one auto reply and one card");
    expect(f.replies[0]!.decision).toBe("once");
    expect(events.permissions[0]!.requestId).toBe(hard.id);
    expect(session.status).toBe("needs_input");
  });

  test("without --auto every request opens a card, and switching to bypass answers the open ones that are not required", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    f.askPermission(SES, { action: "bash", resources: ["ls"] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    await session.setPermissionMode("bypassPermissions");
    await pollUntil(() => f.replies.length === 1, "answered");
    expect(session.init?.permissionMode).toBe("bypassPermissions");
    await expect(session.setPermissionMode("plan")).rejects.toThrow('has no "plan" mode');
  });

  test("a subagent's request is this session's to answer, a sibling's is not", async () => {
    const f = serve();
    f.sessions.set("ses_child", { id: "ses_child", directory: "/work", parentID: SES });
    f.sessions.set("ses_other", { id: "ses_other", directory: "/work" });
    const { session, events } = open(f);
    await session.ready;
    f.askPermission("ses_other", { action: "bash" });
    const child = f.askPermission("ses_child", { action: "bash" });
    await pollUntil(() => events.permissions.length === 1, "the child's card");
    expect(events.permissions[0]!.requestId).toBe(child.id);
    session.answer(child.id, { behavior: "allow" });
    await pollUntil(() => f.replies.length === 1, "reply");
    expect(f.replies[0]).toEqual({ sessionID: "ses_child", requestID: child.id, decision: "once" });
  });
});

describe("restart", () => {
  test("a host that comes back in the middle of a turn finds it still running, and sees it end", async () => {
    const f = serve();
    const first = open(f);
    await first.session.ready;
    await first.session.sendMessage("m1", "go");
    await pollUntil(() => first.session.status === "working", "working");
    // The host dies; the server (outliving it) keeps the turn going. A new host takes the session up.
    sessions.splice(sessions.indexOf(first.session), 1);
    const second = open(f);
    await second.session.ready;
    expect(second.session.status).toBe("working");
    f.endTurn(SES);
    await pollUntil(() => second.session.status === "idle", "idle");
    expect(second.events.results).toHaveLength(1);
  });

  test("a host that comes back with a permission request open shows the same request, answerable once", async () => {
    const f = serve();
    const p = f.askPermission(SES, { action: "bash", resources: ["make"] });
    const { session, events } = open(f);
    await session.ready;
    expect(events.permissions.map((r) => r.requestId)).toEqual([p.id]);
    expect(session.status).toBe("needs_input");
    expect(session.answer(p.id, { behavior: "allow" })).toBe(true);
    await pollUntil(() => f.replies.length === 1, "reply");
    expect(f.replies).toEqual([{ sessionID: SES, requestID: p.id, decision: "once" }]);
  });
});

describe("Stop", () => {
  test("interrupts the running turn through the server and waits for it to end", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    await session.sendMessage("m1", "long job");
    await pollUntil(() => session.status === "working", "working");
    await session.interrupt();
    expect(f.requests.some((r) => r.path === `/api/session/${SES}/interrupt` && r.method === "POST")).toBe(true);
    expect(session.status).toBe("idle");
    expect(events.results.map((r) => r.subtype)).toEqual(["interrupted"]);
  });

  test("stopping a session in a turn interrupts it, then leaves the server", async () => {
    const f = serve();
    const { session, left } = open(f);
    await session.ready;
    await session.sendMessage("m1", "long job");
    await pollUntil(() => session.status === "working", "working");
    await session.stop();
    expect(f.running.size).toBe(0);
    expect(left).toEqual(["left"]);
    expect(session.status).toBe("stopped");
  });
});

describe("the server going away", () => {
  test("a server that dies in a turn and cannot be brought back ends the turn with a failure the person sees, and the next message starts it again", async () => {
    let f = serve();
    let down = false;
    const { session, events } = open(() => { if (down) throw new Error("cannot start"); return f; });
    await session.ready;
    await session.sendMessage("m1", "go");
    await pollUntil(() => session.status === "working", "working");
    down = true;
    f.stop();
    await pollUntil(() => events.results.length === 1, "the turn's failure", { ms: 10_000 });
    expect(events.results[0]!.isError).toBe(true);
    expect(events.results[0]!.error?.message).toContain("OpenCode server stopped");
    expect(session.lastError?.message).toContain("OpenCode server stopped");
    expect(session.status).toBe("idle");
    // A new server (the old one's process is gone) holding the same session.
    down = false;
    f = serve();
    const id = await session.sendMessage("m2", "again");
    expect(f.messages.map((m) => m.id)).toEqual([id]);
  });

  test("one look that fails says nothing about the turn: a timeout or a 5xx from a server that is still there ends nothing", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() === 1, "the stream");
    await session.sendMessage("m1", "go");
    await pollUntil(() => (session as unknown as { running: boolean }).running, "the turn running, as the server's own event said");
    // The server answers its list of what is running with errors for a while, then recovers: still the same turn.
    const real = f.requests.length;
    f.failActive = 3;
    await pollUntil(() => f.requests.slice(real).filter((r) => r.path === "/api/session/active").length >= 4, "four looks", { ms: 10_000 });
    expect(events.results).toEqual([]);
    expect(session.status).toBe("working");
  });

  test("a server replaced under a running turn is a failure, never a success, and is reported once", async () => {
    let f = serve();
    const { session, events } = open(() => f);
    await session.ready;
    await session.sendMessage("m1", "go");
    await pollUntil(() => session.status === "working", "working");
    // The profile's other sessions got a new server up before this one looked: it knows nothing of the turn.
    f.stop();
    (session as unknown as { lose(): void }).lose();
    f = serve();
    await pollUntil(() => events.results.length >= 1, "the turn's end", { ms: 10_000 });
    expect(events.results[0]).toMatchObject({ isError: true, error: { message: expect.stringContaining("OpenCode server stopped") } });
    await new Promise((r) => setTimeout(r, 1500));
    expect(events.results).toHaveLength(1);
    expect(session.status).toBe("idle");
  });

  test("a dropped event stream is picked up again", async () => {
    const f = serve();
    const { session } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() === 1, "the stream");
    f.dropStreams();
    await pollUntil(() => f.streams() === 1, "the stream again", { ms: 10_000 });
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working through the new stream");
  });
});

const colorForm = { title: "Pick", fields: [{ key: "color", type: "string", title: "Color?", required: true, options: [{ value: "r", label: "Red" }, { value: "g", label: "Green" }] }] };

describe("questions the server asks through forms", () => {
  test("a question to pick from opens the question card, and the pick goes back in the form's own type, once", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    f.askForm(SES, colorForm);
    await pollUntil(() => events.permissions.length === 1, "the card");
    const card = events.permissions[0]!;
    expect(card.toolName).toBe("AskUserQuestion");
    expect(card.input).toEqual({ questions: [{ question: "Color?", multiSelect: false, options: [{ label: "Red" }, { label: "Green" }] }] });
    expect(session.status).toBe("needs_input");
    expect(session.answer(card.requestId, { behavior: "allow", updatedInput: { answers: { "Color?": "Green" } } })).toBe(true);
    expect(session.answer(card.requestId, { behavior: "allow", updatedInput: { answers: { "Color?": "Red" } } })).toBe(false);
    await pollUntil(() => f.formReplies.length === 1, "the reply");
    expect(f.formReplies).toEqual([{ sessionID: SES, formID: card.requestId, answer: { color: "g" } }]);
    await pollUntil(() => events.settled.length === 1, "settled");
    expect(events.settled).toEqual([[card.requestId, "answer"]]);
    expect(session.status).toBe("idle");
  });

  test("several questions, a list to pick several from, a yes or no and a hidden field with its default are one form", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = f.askForm(SES, { title: "Setup", fields: [
      { key: "tools", type: "multiselect", title: "Which tools?", options: [{ value: "lint", label: "Linter" }, { value: "fmt", label: "Formatter" }, { value: "ts", label: "Types" }] },
      { key: "ci", type: "boolean", title: "Run in CI?" },
      { key: "token", type: "string", hidden: true, default: "secret-default" },
    ] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    expect((events.permissions[0]!.input as { questions: unknown[] }).questions).toHaveLength(2);
    session.answer(form.id, { behavior: "allow", updatedInput: { answers: { "Which tools?": "Linter, Types", "Run in CI?": "No" } } });
    await pollUntil(() => f.formReplies.length === 1, "the reply");
    expect(f.formReplies[0]!.answer).toEqual({ token: "secret-default", tools: ["lint", "ts"], ci: false });
  });

  test("a question answered in the person's own words takes the words as its answer, in its own type", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = f.askForm(SES, { title: "Count", fields: [{ key: "n", type: "integer", title: "How many?", required: true }] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    const { OWN_WORDS_PREFIX } = await import("../claudeSdk/pollAnswer.js");
    session.answer(form.id, { behavior: "deny", message: `${OWN_WORDS_PREFIX}7` });
    await pollUntil(() => f.formReplies.length === 1, "the reply");
    expect(f.formReplies[0]!.answer).toEqual({ n: 7 });
  });

  test("dismissed, or answered in words that are no answer, cancels the form and carries the person's words to the asker", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = f.askForm(SES, colorForm);
    await pollUntil(() => events.permissions.length === 1, "the card");
    const { OWN_WORDS_PREFIX } = await import("../claudeSdk/pollAnswer.js");
    session.answer(form.id, { behavior: "deny", message: `${OWN_WORDS_PREFIX}neither, I want blue` });
    await pollUntil(() => f.formCancels.length === 1, "the cancel");
    expect(f.formCancels[0]!.message).toContain("neither, I want blue");
    expect(f.formReplies).toEqual([]);
  });

  test("a form with a field that cannot be shown honestly is cancelled, the asker is told why, and the person sees it", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    f.askForm(SES, { title: "Sign in", fields: [{ key: "authorization", type: "external", url: "https://example.com/login", title: "Log in" }] });
    await pollUntil(() => f.formCancels.length === 1, "the cancel");
    expect(f.formCancels[0]!.message).toContain("needs a step outside codecast");
    expect(events.permissions).toEqual([]);
    await pollUntil(() => events.results.length === 1, "told");
    expect(events.results[0]).toMatchObject({ isError: true, error: { message: expect.stringContaining("cannot be answered here") } });
    expect(session.status).toBe("idle");
  });

  test("an answer the server does not accept cancels the form with its words, and the person is told", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    const form = f.askForm(SES, { title: "Pick", fields: [{ key: "tools", type: "multiselect", title: "Which?", minItems: 2, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }] });
    await pollUntil(() => events.permissions.length === 1, "the card");
    f.rejectFormReply = "pick at least 2";
    session.answer(form.id, { behavior: "allow", updatedInput: { answers: { "Which?": "A" } } });
    await pollUntil(() => f.formCancels.length === 1, "the cancel");
    expect(f.formCancels[0]!.message).toContain("was not accepted: ");
    expect(f.formCancels[0]!.message).toContain("pick at least 2");
    await pollUntil(() => events.results.some((r) => r.error?.message.includes("did not accept")), "told");
  });

  test("auto mode never answers a question", async () => {
    const f = serve();
    const { session, events } = open(f, ["--auto"]);
    await session.ready;
    f.askForm(SES, colorForm);
    await pollUntil(() => events.permissions.length === 1, "the card");
    await new Promise((r) => setTimeout(r, 400));
    expect(f.formReplies).toEqual([]);
    expect(f.formCancels).toEqual([]);
    await session.setPermissionMode("bypassPermissions");
    await new Promise((r) => setTimeout(r, 200));
    expect(f.formReplies).toEqual([]);
    expect(session.pending).toHaveLength(1);
  });

  test("the server's own lists catch a form whose event was missed, a subagent's included, and close one answered elsewhere", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    f.muted = true;
    f.askForm(SES, colorForm);
    f.sessions.set("ses_child", { id: "ses_child", directory: "/work", parentID: SES });
    const child = f.askForm("ses_child", { title: "Child asks", fields: [{ key: "ok", type: "boolean", title: "Fine?" }] });
    await pollUntil(() => events.permissions.length === 2, "both found by the lists", { ms: 10_000 });
    expect(events.permissions.map((p) => p.input as { questions: Array<{ question: string }> }).map((i) => i.questions[0]!.question).sort()).toEqual(["Color?", "Fine?"]);
    // Answered in OpenCode's own terminal meanwhile: the card closes.
    f.forms.delete(child.id);
    await pollUntil(() => events.settled.some(([id]) => id === child.id), "settled by the list", { ms: 10_000 });
    expect(events.settled.find(([id]) => id === child.id)![1]).toBe("abort");
  });

  test("a form that belongs to no session (MCP's global one) is not this session's to show or cancel", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    f.askForm("global", { title: "Sign in", fields: [{ key: "k", type: "string" }] });
    await new Promise((r) => setTimeout(r, 400));
    expect(events.permissions).toEqual([]);
    expect(f.formCancels).toEqual([]);
    // Not even asked after: "global" is no session, and no subagent of this one.
    expect(f.requests.some((r) => r.path.startsWith("/api/session/global"))).toBe(false);
  });
});

describe("the session's own environment", () => {
  test("is uploaded before the first message, without the server's password, and again on a new server", async () => {
    let f = serve();
    const { session } = open(() => f, [], { environment: async () => ({ PATH: "/bin", PORT_WEB: "4100", CODECAST_LAUNCH_TOKEN: "t1" }) });
    await session.ready;
    await session.sendMessage("m1", "hello");
    expect(f.environmentUploads).toEqual([{ sessionID: SES, variables: { PATH: "/bin", PORT_WEB: "4100", CODECAST_LAUNCH_TOKEN: "t1" } }]);
    const order = f.requests.filter((r) => (r.method === "PUT" && r.path.endsWith("/environment")) || r.path.endsWith("/prompt")).map((r) => r.method);
    expect(order).toEqual(["PUT", "POST"]);
    await session.sendMessage("m2", "again");
    expect(f.environmentUploads).toHaveLength(1);
    // A new server knows no environment of any session.
    f.stop();
    f = serve();
    (session as unknown as { lose(): void }).lose();
    await session.sendMessage("m3", "after the restart");
    expect(f.environmentUploads).toHaveLength(1);
  });

  test("a message is not sent when the environment could not be set, and that is an error to retry, not a refusal", async () => {
    const f = serve();
    const { session } = open(f, [], { environment: async () => { throw new Error("no environment"); } });
    await session.ready;
    const err = await session.sendMessage("m1", "hello").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OpencodeRefusedError);
    expect(err.message).toContain("was not sent");
    expect(prompts(f)).toHaveLength(0);
  });

  test("a subagent's session gets the environment as soon as it is known", async () => {
    const f = serve();
    const { session } = open(f, [], { environment: async () => ({ PORT_WEB: "4100" }) });
    await session.ready;
    await pollUntil(() => f.streams() === 1, "the stream");
    f.sessions.set("ses_child", { id: "ses_child", directory: "/work", parentID: SES });
    f.publish("session.created", { sessionID: "ses_child", parentID: SES });
    await pollUntil(() => f.environments.has("ses_child"), "the child's environment");
    expect(f.environments.get("ses_child")).toEqual({ PORT_WEB: "4100" });
    // A session of nobody's is given nothing.
    f.sessions.set("ses_other", { id: "ses_other", directory: "/work" });
    f.publish("session.created", { sessionID: "ses_other" });
    await new Promise((r) => setTimeout(r, 300));
    expect(f.environments.has("ses_other")).toBe(false);
  });
});

describe("a message that was not sent is not a refusal", () => {
  test("a session that has stopped, or a server that is not there, is an error the daemon retries", async () => {
    const f = serve();
    const { session } = open(f);
    await session.ready;
    await session.stop();
    const err = await session.sendMessage("m1", "hello").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OpencodeRefusedError);
    expect(err.refused).toBeUndefined();
    let down = false;
    const g = serve();
    const second = open(() => { if (down) throw new Error("no server"); return g; });
    await second.session.ready;
    down = true;
    (second.session as unknown as { lose(): void }).lose();
    const e2 = await second.session.sendMessage("m2", "hello").catch((e) => e);
    expect(e2).not.toBeInstanceOf(OpencodeRefusedError);
    expect(e2.message).toContain("not sent");
  });

  test("only the server's own no and a command that does not work here are refusals", async () => {
    const f = serve();
    f.commands = ["mine"];
    const { session } = open(f);
    await session.ready;
    f.refuseNext = { status: 400, tag: "InvalidRequestError" };
    const no = await session.sendMessage("m1", "hello").catch((e) => e);
    expect(no).toBeInstanceOf(OpencodeRefusedError);
    const custom = await session.sendMessage("m2", "/mine now").catch((e) => e);
    expect(custom).toBeInstanceOf(OpencodeRefusedError);
    expect(custom.message).toContain("/mine is a command of yours");
    expect(custom.message).toContain("does not work in a session without a terminal yet");
    expect(prompts(f)).toHaveLength(1);
  });

  test("a list of commands that cannot be had never blocks a message", async () => {
    const f = serve();
    const { session } = open(f, [], { commands: async () => { throw new Error("no list"); } });
    await session.ready;
    await session.sendMessage("m1", "/mine now");
    expect(prompts(f)).toHaveLength(1);
  });
});

describe("what a look at the server is told, and when", () => {
  test("a turn that started while a look was asking is not ended by the look's older answer", async () => {
    const f = serve();
    const { session, events } = open(f, [], { reconcileMs: 60_000 });
    await session.ready;
    await pollUntil(() => f.streams() === 1, "the stream");
    await new Promise((r) => setTimeout(r, 300)); // the look the stream's opening made is over
    let release!: () => void;
    f.holdActive = new Promise<void>((r) => { release = r; });
    const asked = f.requests.filter((r) => r.path === "/api/session/active").length;
    const look = session.reconcile();
    await pollUntil(() => f.requests.filter((r) => r.path === "/api/session/active").length === asked + 1, "the look asking");
    f.holdActive = null;
    // The look's answer says nothing is running. Then the turn starts, and the event arrives before the answer does.
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working");
    release();
    await look;
    expect(session.status).toBe("working");
    expect(events.results).toEqual([]);
  });

  test("a card that was shown while a look was asking is not settled by the look's older answer", async () => {
    const f = serve();
    const { session, events } = open(f, ["--auto"], { reconcileMs: 60_000 });
    await session.ready;
    await pollUntil(() => f.streams() === 1, "the stream");
    await new Promise((r) => setTimeout(r, 300)); // the look the stream's opening made is over
    // The look has already been told no request is waiting when its form list stalls.
    let release!: () => void;
    f.holdForms = new Promise<void>((r) => { release = r; });
    const asked = f.requests.filter((r) => r.path === `/api/session/${SES}/form`).length;
    const look = session.reconcile();
    await pollUntil(() => f.requests.filter((r) => r.path === `/api/session/${SES}/form`).length === asked + 1, "the look at its forms");
    f.holdForms = null;
    f.askPermission(SES, { action: "external_directory", resources: ["/etc"], metadata: { required: true } });
    await pollUntil(() => events.permissions.length === 1, "the card");
    release();
    await look;
    expect(events.settled).toEqual([]);
    expect(session.pending).toHaveLength(1);
  });

  test("looks never overlap", async () => {
    const f = serve();
    const { session } = open(f, [], { reconcileMs: 60_000 });
    await session.ready;
    let release!: () => void;
    f.holdActive = new Promise<void>((r) => { release = r; });
    const before = f.requests.filter((r) => r.path === "/api/session/active").length;
    const a = session.reconcile();
    const b = session.reconcile();
    await pollUntil(() => f.requests.filter((r) => r.path === "/api/session/active").length === before + 1, "one look asking");
    await new Promise((r) => setTimeout(r, 200));
    expect(f.requests.filter((r) => r.path === "/api/session/active").length).toBe(before + 1);
    f.holdActive = null;
    release();
    await Promise.all([a, b]);
  });

  test("a message taken is work in progress even when every event is missed, and ends when a look finds the run over", async () => {
    const f = serve();
    const { session, events } = open(f, [], { reconcileMs: 100 });
    await session.ready;
    f.muted = true;
    await session.sendMessage("m1", "go");
    expect(session.status).toBe("working");
    // The run began and failed while no event could be heard.
    f.endTurn(SES, "failed");
    await pollUntil(() => events.results.length === 1, "found by a look", { ms: 10_000 });
    expect(events.results[0]).toMatchObject({ subtype: "error", isError: true });
    expect(session.status).toBe("idle");
  });

  test("a look that finds a missed end says how it ended when the server can tell", async () => {
    for (const how of ["interrupted", "succeeded"] as const) {
      const f = serve();
      const { session, events } = open(f, [], { reconcileMs: 100 });
      await session.ready;
      await session.sendMessage("m1", "go");
      await pollUntil(() => session.status === "working", "working");
      f.muted = true;
      f.endTurn(SES, how);
      await pollUntil(() => events.results.length === 1, "found by a look", { ms: 10_000 });
      expect(events.results[0]).toMatchObject({ subtype: how === "interrupted" ? "interrupted" : "success", isError: false });
    }
  });

  test("a message the server took but never started a run for is given up on after a while, without a result", async () => {
    const f = serve();
    f.noTurn = true;
    const { session, events } = open(f, [], { reconcileMs: 100, expectMs: 600 });
    await session.ready;
    await session.sendMessage("m1", "go");
    expect(session.status).toBe("working");
    await pollUntil(() => session.status === "idle", "given up", { ms: 10_000 });
    expect(events.results).toEqual([]);
  });
});

describe("leaving the server comes before the host is told to go", () => {
  test("a stop leaves first and only then ends", async () => {
    const f = serve();
    const order: string[] = [];
    const { session } = open(f, [], { leave: async () => { await new Promise((r) => setTimeout(r, 50)); order.push("left"); } });
    session.on("exit", () => order.push("exit"));
    await session.ready;
    await session.stop();
    expect(order).toEqual(["left", "exit"]);
  });

  test("a start that failed leaves too, before the exit", async () => {
    const f = serve();
    f.sessions.clear();
    const order: string[] = [];
    const { session } = open(f, [], { leave: async () => { await new Promise((r) => setTimeout(r, 50)); order.push("left"); } });
    session.on("exit", () => order.push("exit"));
    await session.ready.catch(() => {});
    await pollUntil(() => order.includes("exit"), "the exit");
    expect(order).toEqual(["left", "exit"]);
  });

  test("a session that is leaving does not ask for its server again", async () => {
    const f = serve();
    let asked = 0;
    const { session } = open(() => { asked++; return f; }, [], { leave: async () => { await new Promise((r) => setTimeout(r, 300)); }, reconcileMs: 20 });
    await session.ready;
    // The connection was lost just before: anything that looks now would bring the server up again, and take a lease.
    (session as unknown as { lose(): void }).lose();
    const stopping = session.stop();
    const during = asked;
    // Anything that would reach the server while the session is leaving does not bring it up again, or take a lease on it.
    await session.setModel("p/m").catch(() => {});
    await stopping;
    expect(asked).toBe(during);
  });
});
