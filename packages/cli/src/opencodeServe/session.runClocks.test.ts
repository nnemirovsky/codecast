// What a look may conclude from the session's two clocks (busy and idle), and how old a message id is.
// The server is the fake 2.x one (testing/fakeServe.ts). Nothing here ran against a real OpenCode.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import type { SdkTurnError } from "../claudeSdk/protocol.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { idTime, opencodeId } from "./ledger.js";
import { OpencodeServeSession, type OpencodeSessionOptions } from "./session.js";
import { basicAuth } from "./serverRecord.js";
import { startFakeServe, type FakeServe } from "./testing/fakeServe.js";

const PW = "pw-for-tests";
const SES = "ses_test1";
let dir: string;
const fakes: FakeServe[] = [];
const sessions: OpencodeServeSession[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-clocks-")); });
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
  const results: Array<{ subtype: string; isError: boolean; error: SdkTurnError | null }> = [];
  const session = new OpencodeServeSession(spec, {
    server: async () => ({ conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" }),
    dir, reconcileMs: 100, sendTimeoutMs: 400, ...extra,
  });
  session.on("result", (r) => results.push(r));
  sessions.push(session);
  return { session, results };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("when a message id was minted", () => {
  test("an id minted now says so, though it keeps only 36 bits of the time", () => {
    const now = Date.now();
    expect(now).toBeGreaterThan(2 ** 36); // the case: a present-day time does not fit in what the id keeps
    const id = opencodeId("msg_", now);
    expect(idTime(id, now + 5_000)).toBe(now);
    expect(idTime(id, now)).toBe(now);
    // Months later it is still the same moment, and so is an id a year old.
    expect(idTime(id, now + 200 * 86_400_000)).toBe(now);
    const year = opencodeId("msg_", now - 365 * 86_400_000);
    expect(idTime(year, now)).toBe(now - 365 * 86_400_000);
    expect(idTime("msg_zzz", now)).toBeUndefined();
  });
});

describe("a retry of a message the server already holds", () => {
  const retry = async (ranBefore: boolean) => {
    const f = serve();
    f.noTurn = true;
    if (ranBefore) { f.startTurn(SES); f.endTurn(SES); await wait(10); }
    const first = open(f, { expectMs: 5_000 });
    await first.session.ready;
    await first.session.sendMessage("m1", "hello");
    await first.session.interrupt();
    expect(f.messages.length).toBe(1);
    if (!ranBefore) { await wait(10); f.startTurn(SES); f.endTurn(SES); }
    // A host that restarted: a new session over the same ledger asks again.
    const again = open(f, { expectMs: 5_000 });
    await again.session.ready;
    await again.session.sendMessage("m1", "hello");
    return again.session;
  };

  test("a session that ran only before the message was minted waits for the run of that message", async () => {
    expect((await retry(true)).status).toBe("working");
  });

  test("a session that ran after the message was minted does not wait, and says no second finished notice", async () => {
    expect((await retry(false)).status).toBe("idle");
  });
});

describe("a look at a session that is busy and has not gone idle", () => {
  test("it is running, not over: the first run of a session ends no turn because the server stops listing it", async () => {
    const f = serve();
    f.noTurn = true;
    const { session, results } = open(f);
    await session.ready;
    await session.sendMessage("m1", "hello");
    // The run begins; no event says so, and the server no longer lists it as active. The session never went idle.
    f.muted = true;
    f.startTurn(SES);
    f.running.delete(SES);
    await wait(600);
    expect(results).toEqual([]);
    expect(session.status).toBe("working");
  });
});

describe("a session that could not be read just before a message was sent", () => {
  test("has no baseline: an earlier run is not this message's, and only an idle time since the send says one came and went", async () => {
    const f = serve();
    f.noTurn = true;
    let failNext = false;
    const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
      if (failNext && String(url).endsWith(`/api/session/${SES}`) && (init?.method ?? "GET") === "GET") { failNext = false; throw new Error("no answer"); }
      return fetch(url, init);
    }) as typeof fetch;
    const { session, results } = open(f, {
      reconcileMs: 600_000, expectMs: 600_000,
      server: async () => ({ conn: { baseUrl: f.url, auth: basicAuth(PW), fetch: flaky }, key: "machine" }),
    });
    await session.ready;
    // A run that began and ended before: its busy time is older than anything this message brings.
    f.startTurn(SES);
    f.endTurn(SES);
    await wait(20);
    failNext = true;
    await session.sendMessage("m1", "hello");
    expect(failNext).toBe(false);
    // The look finds the session idle after an earlier run, nothing more: that run is not this message's.
    await session.reconcile();
    expect(results).toEqual([]);
    expect(session.status).toBe("working");
    // A run that came and went after the send, with every event missed, is found by the idle time.
    f.muted = true;
    await wait(20);
    f.startTurn(SES);
    f.endTurn(SES);
    await session.reconcile();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ isError: false, subtype: "success" });
  });

  /** A server whose session cannot be read just before the message is sent, and which does `during` while the message is being posted. */
  const noBaseline = (during: () => void) => {
    const armed = { failNext: false };
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      if (armed.failNext && String(url).endsWith(`/api/session/${SES}`) && (init?.method ?? "GET") === "GET") { armed.failNext = false; throw new Error("no answer"); }
      const r = await fetch(url, init);
      if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/prompt")) during();
      return r;
    }) as typeof fetch;
    return { fetcher, armed };
  };

  test("a run the server does not list as active is not reported idle while it works", async () => {
    const f = serve();
    f.noTurn = true;
    const flaky = noBaseline(() => {});
    const { session, results } = open(f, { reconcileMs: 50, expectMs: 100, server: async () => ({ conn: { baseUrl: f.url, auth: basicAuth(PW), fetch: flaky.fetcher }, key: "machine" }) });
    await session.ready;
    flaky.armed.failNext = true;
    await session.sendMessage("m1", "hello");
    // The run begins after the post, no event says so, and the server does not list it as active: it is busy and has never been idle.
    f.muted = true;
    f.startTurn(SES);
    f.running.delete(SES);
    await wait(500); // several looks, and well past what is waited for a run to begin
    expect(results).toEqual([]);
    expect(session.status).toBe("working");
  });

  test("a run that began and ended before the post returned gives its result", async () => {
    const f = serve();
    f.noTurn = true;
    f.muted = true;
    const flaky = noBaseline(() => { f.startTurn(SES); f.endTurn(SES, "succeeded"); });
    const { session, results } = open(f, { reconcileMs: 600_000, expectMs: 600_000, server: async () => ({ conn: { baseUrl: f.url, auth: basicAuth(PW), fetch: flaky.fetcher }, key: "machine" }) });
    await session.ready;
    flaky.armed.failNext = true;
    await session.sendMessage("m1", "hello");
    await session.reconcile();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ isError: false, subtype: "success" });
  });
});
