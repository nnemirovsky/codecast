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
    await expect(session.sendMessage("m1", "/undo")).rejects.toThrow("/undo runs only in OpenCode's terminal");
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
  test("a server that dies in a turn ends the turn with a failure the person sees, and the next message starts it again", async () => {
    let f = serve();
    const { session, events } = open(() => f);
    await session.ready;
    await session.sendMessage("m1", "go");
    await pollUntil(() => session.status === "working", "working");
    f.stop();
    await pollUntil(() => events.results.length === 1, "the turn's failure", { ms: 10_000 });
    expect(events.results[0]!.isError).toBe(true);
    expect(events.results[0]!.error?.message).toContain("OpenCode server stopped");
    expect(session.lastError?.message).toContain("OpenCode server stopped");
    expect(session.status).toBe("idle");
    // A new server (the old one's process is gone) holding the same session.
    f = serve();
    const id = await session.sendMessage("m2", "again");
    expect(f.messages.map((m) => m.id)).toEqual([id]);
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
