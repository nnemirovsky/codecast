// What a look at the server may conclude, and how a session behaves at its edges: a run that begins while a look asks, a
// host restarted mid-turn, a slow server (and how long one is waited for), a stop before any run, a retry of a message long
// done. The server is the fake 2.x one (testing/fakeServe.ts). Nothing here ran against a real OpenCode.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import type { SdkActivity, SdkTurnError } from "../claudeSdk/protocol.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { OpencodeServerSlowError } from "./api.js";
import { OpencodeServeSession, type OpencodeSessionOptions } from "./session.js";
import { basicAuth } from "./serverRecord.js";
import { startFakeServe, type FakeServe } from "./testing/fakeServe.js";

const PW = "pw-for-tests";
const SES = "ses_test1";
let dir: string;
const fakes: FakeServe[] = [];
const sessions: OpencodeServeSession[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-looks-")); });
afterEach(async () => {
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

function open(f: FakeServe, extra: Partial<OpencodeSessionOptions> = {}) {
  const spec: SdkLaunchSpec = { agent: "opencode", conversationId: "conv1", sessionId: SES, resume: true, cwd: "/work", executable: "opencode", args: [], env: {} };
  const events = { results: [] as Array<{ subtype: string; isError: boolean; error: SdkTurnError | null }>, activity: [] as SdkActivity[] };
  const session = new OpencodeServeSession(spec, {
    server: async () => ({ conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" }),
    dir, reconcileMs: 100, sendTimeoutMs: 400, ...extra,
  });
  session.on("result", (r) => events.results.push(r));
  session.on("activity", (a) => events.activity.push(a));
  sessions.push(session);
  return { session, events };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a look never outranks what happened while it asked", () => {
  test("a run that begins while a look is asking for how the last one ended is not ended with that outcome", async () => {
    const f = serve();
    f.noTurn = true;
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    // A turn that ran and succeeded before: its outcome is what the session still says.
    f.startTurn(SES);
    f.endTurn(SES, "succeeded");
    await pollUntil(() => events.results.length === 1, "that turn's end");
    events.results.length = 0;
    // A message is taken and no run has begun: the session waits for one.
    await session.sendMessage("m1", "hello");
    // The look asks how the last run ended, and the answer is held. It was read before anything began.
    let release!: () => void;
    f.holdSession = new Promise<void>((r) => { release = r; });
    const asked = f.requests.length;
    await pollUntil(() => f.requests.slice(asked).some((r) => r.method === "GET" && r.path === `/api/session/${SES}`), "the look asking for the session");
    // The run begins while that is unanswered, and its start event comes later than the answer: the order is fixed here, not left to timing.
    f.muted = true;
    f.startTurn(SES);
    f.holdSession = null;
    release();
    await wait(400);
    expect(events.results).toEqual([]);
    f.muted = false;
    f.publish("session.execution.started", { sessionID: SES });
    await pollUntil(() => session.status === "working", "working");
    expect(events.results).toEqual([]);
    f.endTurn(SES);
    await pollUntil(() => events.results.length === 1, "the run's own end");
  });

  test("a run the session itself says is still going is not over because a look found none active", async () => {
    const f = serve();
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    f.startTurn(SES);
    f.endTurn(SES, "failed");
    await pollUntil(() => events.results.length === 1, "that turn's end");
    events.results.length = 0;
    await wait(5);
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working");
    // The server stops listing it as active, and the session's own clocks say it got busy after it last went idle.
    f.running.delete(SES);
    await wait(500);
    expect(events.results.filter((r) => r.isError)).toEqual([]);
    expect(session.status).toBe("working");
    f.startTurn(SES);
    f.endTurn(SES);
    await pollUntil(() => session.status === "idle", "idle");
  });
});

describe("a host restarted in the middle of a turn", () => {
  test("reports the session boundary first and the turn after it, so the app is not told idle while it works", async () => {
    const f = serve();
    f.startTurn(SES);
    const { session, events } = open(f);
    await session.ready;
    await pollUntil(() => session.status === "working", "working");
    const order = events.activity.map((a) => (a.sessionBoundary ? "boundary" : a.status));
    expect(order[0]).toBe("boundary");
    expect(order[order.length - 1]).toBe("thinking");
    expect(session.activity?.status).toBe("thinking");
  });
});

describe("a slow server is not a dead one", () => {
  test("a server that is alive and does not answer ends no turn", async () => {
    const f = serve();
    let slow = false;
    const { session, events } = open(f, {
      server: async () => {
        if (slow) throw new OpencodeServerSlowError("the OpenCode server for machine is running but does not answer: no answer (TimeoutError)");
        return { conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" };
      },
    });
    await session.ready;
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working");
    slow = true;
    f.failActive = 2; // the look fails once, the connection is let go, and the next one must ask for the server again
    await wait(700);
    expect(events.results).toEqual([]);
    expect(session.status).toBe("working");
    // It answers again, and the turn goes on to its own end.
    slow = false;
    f.endTurn(SES);
    await pollUntil(() => events.results.length === 1, "the result");
    expect(events.results[0]).toMatchObject({ isError: false });
  });

  test("one that cannot be brought up still ends the turn, as before", async () => {
    const f = serve();
    let down = false;
    const { session, events } = open(f, {
      server: async () => {
        if (down) throw new Error("the OpenCode server did not start: nothing listening");
        return { conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" };
      },
    });
    await session.ready;
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working");
    down = true;
    f.failActive = 2;
    await pollUntil(() => events.results.length > 0, "the failed turn");
    expect(events.results[0]!.isError).toBe(true);
  });
});

describe("a message taken and not yet run", () => {
  test("stopping before any run began says the session is idle, not thinking", async () => {
    const f = serve();
    f.noTurn = true;
    const { session, events } = open(f);
    await session.ready;
    await session.sendMessage("m1", "hello");
    expect(session.activity?.status).toBe("thinking");
    await session.interrupt();
    expect(session.activity).toMatchObject({ status: "idle", turnCompletedAt: expect.any(Number) });
    expect(session.status).toBe("idle");
    expect(events.activity[events.activity.length - 1]!.status).toBe("idle");
  });

  test("a retry that finds its message already run is not waited on, and no second finished notice follows", async () => {
    const f = serve();
    const { session, events } = open(f, { expectMs: 300 });
    await session.ready;
    await session.sendMessage("m1", "hello [end]");
    await pollUntil(() => events.results.length === 1, "the turn's end");
    const before = events.activity.length;
    await session.sendMessage("m1", "hello [end]");
    expect(session.status).toBe("idle");
    await wait(900);
    expect(events.activity.length).toBe(before);
    expect(events.results).toHaveLength(1);
  });

  test("a retry that finds its message the server has not run yet waits for the run", async () => {
    const f = serve();
    f.noTurn = true;
    const { session } = open(f, { expectMs: 5_000 });
    await session.ready;
    await session.sendMessage("m1", "hello");
    await session.interrupt();
    expect(session.status).toBe("idle");
    await session.sendMessage("m1", "hello");
    expect(session.status).toBe("working");
  });
});

describe("a form that cannot be shown", () => {
  test("is cancelled with words that say only a new session started in Terminal can answer it", async () => {
    const f = serve();
    const { session } = open(f);
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    f.askForm(SES, { title: "Sign in", metadata: { kind: "mcp-elicitation" }, fields: [{ key: "k", type: "string", title: "Code" }] });
    await pollUntil(() => f.formCancels.length === 1, "the cancel");
    const said = f.formCancels[0]!.message!;
    expect(said).toContain("Only a new session started in Terminal can answer it.");
    expect(said).not.toContain("OpenCode's terminal");
  });
});

describe("a server that is alive and does not answer", () => {
  const slowFor = (slowMs: number) => {
    const f = serve();
    let slow = false;
    const asked: number[] = [];
    const { session, events } = open(f, {
      slowMs,
      server: async () => {
        asked.push(Date.now());
        if (slow) throw new OpencodeServerSlowError("the OpenCode server for machine is running but does not answer: no answer (TimeoutError)");
        return { conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" };
      },
    });
    const results = events.results;
    return { f, session, results, setSlow: (v: boolean) => { slow = v; if (v) f.failActive = 1; } }; // one failed look lets the connection go, so the next asks for the server again
  };

  test("after its bound of only slow answers the turn is lost, and the person is told", async () => {
    const { f, session, results, setSlow } = slowFor(500);
    await session.ready;
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working");
    setSlow(true);
    await pollUntil(() => results.length === 1, "the turn lost");
    expect(results[0]).toMatchObject({ isError: true, error: { message: expect.stringContaining("OpenCode server stopped") } });
  });

  test("one answer starts the count again", async () => {
    const { f, session, results, setSlow } = slowFor(2_500);
    await session.ready;
    f.startTurn(SES);
    await pollUntil(() => session.status === "working", "working");
    // Two stretches of slowness, each shorter than the bound, with an answer between them: together longer than the bound.
    setSlow(true);
    await wait(1_300);
    setSlow(false);
    f.failActive = 100; // its lists fail meanwhile: the server's proof is the only answer it gives
    await wait(400);
    setSlow(true);
    await wait(1_300);
    expect(results).toEqual([]);
    expect(session.status).toBe("working");
    // And an unbroken stretch past the bound does end it.
    await pollUntil(() => results.length === 1, "the turn lost");
  });
});

describe("a form settled while a look was asking about forms", () => {
  test("is not asked about again from that look's older list", async () => {
    const f = serve();
    const { session } = open(f);
    let shown = 0;
    session.on("permission", () => { shown++; });
    await session.ready;
    await pollUntil(() => f.streams() > 0, "the event stream");
    const form = f.askForm(SES, { title: "Questions", metadata: { kind: "question" }, fields: [{ key: "q0", title: "Runtime", description: "Which runtime?", type: "string", options: [{ value: "Bun", label: "Bun" }] }] });
    await pollUntil(() => session.pending.length === 1, "the card");
    // A look takes the list of forms (with the form on it) and is held before it reports.
    let release!: () => void;
    f.holdForms = new Promise<void>((r) => { release = r; });
    const asked = f.requests.length;
    await pollUntil(() => f.requests.slice(asked).some((r) => r.method === "GET" && r.path === `/api/session/${SES}/form`), "the look asking for forms");
    // The person answers meanwhile, and the server settles the form.
    expect(session.answer(form.id, { behavior: "allow", updatedInput: { answers: { "Which runtime?": "Bun" } } })).toBe(true);
    await pollUntil(() => session.pending.length === 0, "the form settled");
    f.holdForms = null;
    release();
    await wait(400);
    expect(session.pending).toEqual([]);
    expect(shown).toBe(1); // it was shown once, and not again from the older list
  });
});
