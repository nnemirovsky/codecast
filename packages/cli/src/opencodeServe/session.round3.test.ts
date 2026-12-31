// What a look may conclude from the session's two clocks, how old a message id is, and how long a slow server is waited for.
// The server is the fake 2.x one (testing/fakeServe.ts). Nothing here ran against a real OpenCode.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import type { SdkTurnError } from "../claudeSdk/protocol.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { OpencodeServerSlowError } from "./api.js";
import { idTime, opencodeId } from "./ledger.js";
import { OpencodeServeSession, type OpencodeSessionOptions } from "./session.js";
import { basicAuth } from "./serverRecord.js";
import { startFakeServe, type FakeServe } from "./testing/fakeServe.js";

const PW = "pw-for-tests";
const SES = "ses_test1";
let dir: string;
const fakes: FakeServe[] = [];
const sessions: OpencodeServeSession[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-round3-")); });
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

describe("a server that is alive and does not answer", () => {
  const slowFor = (slowMs: number) => {
    const f = serve();
    let slow = false;
    const asked: number[] = [];
    const { session, results } = open(f, {
      slowMs,
      server: async () => {
        asked.push(Date.now());
        if (slow) throw new OpencodeServerSlowError("the OpenCode server for machine is running but does not answer: no answer (TimeoutError)");
        return { conn: { baseUrl: f.url, auth: basicAuth(PW) }, key: "machine" };
      },
    });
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
    await wait(400);
    setSlow(true);
    await wait(1_300);
    expect(results).toEqual([]);
    expect(session.status).toBe("working");
    // And an unbroken stretch past the bound does end it.
    await pollUntil(() => results.length === 1, "the turn lost");
  });
});
