// A question of OpenCode's reaches the person, and their answer reaches the server: the whole way, with the real backend,
// real host processes and a real (fake) `opencode serve` process. The form is the one OpenCode's question tool makes
// (cli-rs/crates/acp/tests/acp/elicitation.rs: "Questions", kind "question", fields q0 and q1 with `custom`), and the answers
// are what the web sends (a __cc_poll message that names the card's tool_use_id). Nothing here ran a real OpenCode.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SdkQuestionOpenError } from "../claudeSdk/backend.js";
import { readHostState } from "../claudeSdk/client.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { until, fakeWorld } from "../claudeSdk/testing/harness.js";
import { LateAnswerError } from "../lateAnswer.js";
import { backends, makeBackend, worlds, useBackends } from "../test-helpers/sdkBackendWorld.js";
import { OpencodeApi } from "./api.js";
import { CLOSED_ANSWER_LOST, CLOSED_NOBODY_WAITS, CLOSED_NOT_ACCEPTED, CLOSED_SESSION_ENDED, FormCards, type CardLine } from "./formCard.js";
import { sentAs } from "./ledger.js";
import { servePaths } from "./paths.js";
import { ensureServer, releaseLease } from "./serverProcess.js";
import { readRecord } from "./serverRecord.js";
import { fakeOpencode } from "./testing/shim.js";

useBackends();
const T = 120_000;
let serveDir: string;
let fake: ReturnType<typeof fakeOpencode>;
const saved = process.env.CODECAST_OPENCODE_SERVE_DIR;

beforeEach(() => {
  serveDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-card-"));
  process.env.CODECAST_OPENCODE_SERVE_DIR = serveDir;
  fake = fakeOpencode();
});
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 200));
  const rec = readRecord(servePaths("machine", serveDir));
  if (rec) try { process.kill(rec.pid, "SIGKILL"); } catch {}
  fake.cleanup();
  fs.rmSync(serveDir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.CODECAST_OPENCODE_SERVE_DIR; else process.env.CODECAST_OPENCODE_SERVE_DIR = saved;
});

/** Every line the backend wrote into the conversation, as the daemon's addOwnMessages would have taken it. */
const wrote = () => {
  const lines: CardLine[] = [];
  return { lines, post: async (_conv: string, more: CardLine[]) => { lines.push(...more); } };
};
const cardsOf = (lines: CardLine[]) => lines.filter((l) => l.toolCalls?.some((c) => c.name === "AskUserQuestion"));
const resultsOf = (lines: CardLine[]) => lines.flatMap((l) => l.toolResults ?? []);

async function world(post = wrote(), over: Parameters<typeof makeBackend>[2] = {}) {
  const w = fakeWorld([], {}, "oc");
  worlds.push(w);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const server = await ensureServer({ key: "machine", binary: fake.binary, cwd: w.dir, env, dir: serveDir, noLaunchd: true, lease: { id: "start" } });
  const api = new OpencodeApi({ baseUrl: server.baseUrl, auth: server.auth });
  const session = await api.createSession({ directory: w.dir });
  const spec: SdkLaunchSpec = { agent: "opencode", conversationId: "conv1", sessionId: session.id, resume: true, cwd: w.dir, executable: fake.binary, args: ["--auto"], env: {} };
  const b = makeBackend(w, () => null, { post: post.post, ...over });
  await b.backend.start("conv1", spec);
  await releaseLease("machine", "start", { dir: serveDir });
  /** What the server was told, from the fake (it runs in its own process). */
  const told = async (): Promise<{ formReplies: Array<{ sessionID: string; formID: string; answer: Record<string, unknown> }>; formCancels: Array<{ sessionID: string; formID: string; message: string | null }> }> =>
    (await fetch(`${server.baseUrl}/test/state`, { headers: { authorization: server.auth } })).json() as never;
  const poll = (formId: string, extra: Record<string, unknown>) => JSON.stringify({ __cc_poll: true, tool_use_id: formId, ...extra });
  /** What the server in its own process does from now on (fakeServe.ts `/test/set`). */
  const set = (what: Record<string, unknown>) => fetch(`${server.baseUrl}/test/set`, { method: "POST", headers: { authorization: server.auth, "content-type": "application/json" }, body: JSON.stringify(what) });
  return { ...b, world: w, api, post, sessionId: session.id, told, poll, set };
}

const open = async (w: Awaited<ReturnType<typeof world>>, text: string) => {
  await w.backend.deliver("conv1", "m1", text);
  const card = await until(() => cardsOf(w.post.lines)[0] ?? null, 60_000, "the question card");
  return { card, formId: card.toolCalls![0]!.id };
};

describe("a question of OpenCode's, on the card", () => {
  test("it is a card in the conversation, and the person's picks reach the server in the form's own types, once", async () => {
    const w = await world();
    const { card, formId } = await open(w, "ask me [form]");
    expect(card.messageUuid).toBe(`opencode-form-${formId}`);
    expect(card.toolCalls![0]).toMatchObject({ name: "AskUserQuestion", input: { questions: [
      { question: "Which runtime?", header: "Runtime", multiSelect: false, options: [{ label: "Bun", description: "Fast" }, { label: "Node", description: "Stable" }] },
      { question: "What matters?", header: "Goals", multiSelect: true, options: [{ label: "Fast", description: "Speed" }] },
    ] } });
    // The host's request is the card's own: no permission card is opened for it as well.
    expect(w.permissions).toEqual([]);
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, { keys: ["2", "1", "Right"] }))).toBe("answered");
    await until(async () => (await w.told()).formReplies.length || null, 30_000, "the answer at the server");
    expect((await w.told()).formReplies).toEqual([{ sessionID: w.sessionId, formID: formId, answer: { q0: "Node", q1: ["Fast"] } }]);
    expect((await w.told()).formCancels).toEqual([]);
    // The card is closed with its result, once.
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    // In the words Claude's own result uses, which is what the web and the phone read the picks back from.
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: `User has answered your questions: "Which runtime?"="Node", "What matters?"="Fast". You can now continue with the user's answers in mind.` }]);
    expect(cardsOf(w.post.lines)).toHaveLength(1);
  }, T);

  test("a daemon that restarts finds the open question without writing a second card, and a closed one never comes back", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    w.backend.detachAll();
    backends.splice(backends.indexOf(w.backend), 1);
    const second = wrote();
    const again = makeBackend(w.world, () => null, { post: second.post });
    await again.backend.reattachAll();
    await until(() => again.backend.owns("conv1") || null, 30_000, "the host again");
    await new Promise((r) => setTimeout(r, 1500));
    expect(second.lines).toEqual([]);
    // Answered by the new daemon: its card closes, and a third daemon writes nothing more for it.
    expect(await again.backend.deliver("conv1", "a1", w.poll(formId, { keys: ["1", "Right"] }))).toBe("answered");
    await until(() => resultsOf(second.lines).length || null, 30_000, "the card closed");
    again.backend.detachAll();
    backends.splice(backends.indexOf(again.backend), 1);
    const third = wrote();
    const last = makeBackend(w.world, () => null, { post: third.post });
    await last.backend.reattachAll();
    await new Promise((r) => setTimeout(r, 1500));
    expect(third.lines).toEqual([]);
  }, T);

  test("a question settled while no daemon was reading closes its card when the host's list is read", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    w.backend.detachAll();
    backends.splice(backends.indexOf(w.backend), 1);
    await w.api.formCancel(w.sessionId, formId, "gone");
    const second = wrote();
    const again = makeBackend(w.world, () => null, { post: second.post });
    await again.backend.reattachAll();
    await until(() => resultsOf(second.lines).length || null, 60_000, "the card closed");
    expect(resultsOf(second.lines)).toEqual([{ toolUseId: formId, content: CLOSED_NOBODY_WAITS }]);
  }, T);

  test("an answer to a question that is gone is told to the person and is not sent, as for Claude", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, { keys: ["1", "Right"] }))).toBe("answered");
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    await expect(w.backend.deliver("conv1", "a2", w.poll(formId, { keys: ["2", "Right"] }))).rejects.toBeInstanceOf(LateAnswerError);
    expect((await w.told()).formReplies).toHaveLength(1);
  }, T);

  test("a host that dies with a question open leaves its card open, and the next host's answer closes it", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    process.kill(readHostState(w.sessionId, w.world.hostDir)!.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 2500));
    // Nothing closed it: the form is the server's, and still stands.
    expect(resultsOf(w.post.lines)).toEqual([]);
    expect(await w.api.forms(w.sessionId)).toHaveLength(1);
    // The next host lists it again without a second card, and the answer typed on the card reaches the server.
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, { keys: ["1", "Right", "1", "Right"] }))).toBe("answered");
    await until(async () => (await w.told()).formReplies.length || null, 60_000, "the answer at the server");
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(cardsOf(w.post.lines)).toHaveLength(1);
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: expect.stringContaining(`"Which runtime?"="Bun"`) }]);
  }, T);

  test("the end of the session closes a card its host never settled", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    await w.backend.stop("conv1", { forget: true });
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: CLOSED_SESSION_ENDED }]);
  }, T);

  test("words typed at a card of several questions answer each question that has a place for words", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, { text: "Runtime: Deno\n\nGoals: Fast, Small", display: "Runtime: Deno  ·  Goals: Fast, Small" }))).toBe("answered");
    await until(async () => (await w.told()).formReplies.length || null, 30_000, "the answer at the server");
    const told = await w.told();
    expect(told.formReplies[0]!.answer).toEqual({ q0: "Deno", q1: ["Fast", "Small"] });
    expect(told.formCancels).toEqual([]);
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: `User has answered your questions: "Which runtime?"="Deno", "What matters?"="Fast, Small". You can now continue with the user's answers in mind.` }]);
  }, T);

  test("words at a card with no place for them cancel it, and the card says the words were passed on", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form-pick]");
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, { text: "Runtime: Deno", display: "Deno" }))).toBe("answered");
    await until(async () => (await w.told()).formCancels.length || null, 30_000, "the cancel");
    expect((await w.told()).formReplies).toEqual([]);
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    const [closed] = resultsOf(w.post.lines);
    expect(closed!.toolUseId).toBe(formId);
    expect(closed!.content).toContain("Deno");
  }, T);

  test("a card whose first write failed is there once the post works (the retry by itself is proved in the card unit tests)", async () => {
    let failures = 1;
    const post = wrote();
    const flaky = { lines: post.lines, post: async (c: string, more: CardLine[]) => { if (failures-- > 0) throw new Error("offline"); await post.post(c, more); } };
    const w = await world(flaky);
    await w.backend.deliver("conv1", "m1", "ask me [form]");
    const card = await until(() => cardsOf(post.lines)[0] ?? null, 60_000, "the question card, written by a later try");
    expect(card.toolCalls![0]!.name).toBe("AskUserQuestion");
    expect(failures).toBeLessThan(0);
  }, T);
});

describe("an answer that did not arrive", () => {
  const told = (errors: string[]) => ({ turnError: (_c: string, _s: string, e: { message: string }) => { errors.push(e.message); } });
  const PICKS = { keys: ["1", "Right", "1", "Right"] };

  test("is not shown as given: its card closes with what happened, a fresh card of its own opens, and an answer on that one is taken", async () => {
    const errors: string[] = [];
    const w = await world(wrote(), told(errors));
    const { card, formId } = await open(w, "ask me [form]");
    await w.set({ failFormReplies: 1 });
    const before = Date.now();
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, PICKS))).toBe("answered");
    await until(() => errors.find((e) => e.includes("did not reach OpenCode")) ?? null, 30_000, "the person told");
    const fresh = await until(() => cardsOf(w.post.lines)[1] ?? null, 30_000, "the fresh card");
    const callId = fresh.toolCalls![0]!.id;
    expect(callId).not.toBe(formId);
    // The first card says no answer was given (not the picks), the form was not settled, and the fresh card is new now.
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: CLOSED_ANSWER_LOST }]);
    expect(fresh.timestamp).toBeGreaterThanOrEqual(before);
    expect(card.timestamp).toBeLessThan(before);
    expect(await w.api.forms(w.sessionId)).toHaveLength(1);
    expect((await w.told()).formReplies).toEqual([]);
    // An answer to the second card is taken, and closes it with the picks.
    expect(await w.backend.deliver("conv1", "a2", w.poll(callId, PICKS))).toBe("answered");
    await until(() => resultsOf(w.post.lines).filter((r) => r.toolUseId === callId).length || null, 30_000, "the second card closed");
    expect(resultsOf(w.post.lines).find((r) => r.toolUseId === callId)).toEqual({ toolUseId: callId, content: expect.stringContaining(`"Which runtime?"="Bun"`) });
    const sent = (await w.told()).formReplies;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.formID).toBe(formId);
  }, T);

  test("one the server does not accept, whose cancel then fails, closes its card with the reason and the form gets a fresh card", async () => {
    const errors: string[] = [];
    const w = await world(wrote(), told(errors));
    const { formId } = await open(w, "ask me [form]");
    await w.set({ rejectFormReply: "too many", failFormCancels: 1 });
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, PICKS))).toBe("answered");
    const fresh = await until(() => cardsOf(w.post.lines)[1] ?? null, 30_000, "the fresh card");
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: CLOSED_NOT_ACCEPTED }]);
    expect(fresh.toolCalls![0]!.id).not.toBe(formId);
    expect(await w.api.forms(w.sessionId)).toHaveLength(1);
    expect((await w.told()).formCancels).toEqual([]);
  }, T);

  test("one the server took whose own answer was lost is shown as given once the form is gone from its list", async () => {
    const errors: string[] = [];
    const w = await world(wrote(), told(errors));
    const { formId } = await open(w, "ask me [form]");
    await w.set({ loseFormReplies: 1, muted: true }); // and no event says the form settled
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, PICKS))).toBe("answered");
    await until(() => resultsOf(w.post.lines).length || null, 60_000, "the card closed");
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: expect.stringContaining(`"Which runtime?"="Bun"`) }]);
    expect(errors).toEqual([]);
  }, T);

  test("one for a form that was settled before it got there is not shown as given, and the person is told", async () => {
    const errors: string[] = [];
    const w = await world(wrote(), told(errors));
    const { formId } = await open(w, "ask me [form]");
    await w.set({ muted: true }); // the host does not hear that the form was cancelled
    await w.api.formCancel(w.sessionId, formId, "gone");
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, PICKS))).toBe("answered");
    await until(() => errors.find((e) => e.includes("no longer open")) ?? null, 30_000, "the person told");
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: CLOSED_NOBODY_WAITS }]);
  }, T);
});

describe("a question whose card was closed while the form still stands", () => {
  test("gets a fresh card of its own, and an answer on that card answers the form", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    const cards = await (w.backend as unknown as { cards(): Promise<FormCards> }).cards();
    await cards.close("conv1", formId, "closed by mistake");
    // A daemon that restarts finds the host listing the form again.
    w.backend.detachAll();
    backends.splice(backends.indexOf(w.backend), 1);
    const second = wrote();
    const again = makeBackend(w.world, () => null, { post: second.post });
    await again.backend.reattachAll();
    const fresh = await until(() => cardsOf(second.lines)[0] ?? null, 30_000, "the fresh card");
    const callId = fresh.toolCalls![0]!.id;
    expect(callId).not.toBe(formId);
    expect(fresh.messageUuid).not.toBe(`opencode-form-${formId}`);
    expect(await again.backend.deliver("conv1", "a1", w.poll(callId, { keys: ["1", "Right", "1", "Right"] }))).toBe("answered");
    await until(async () => (await w.told()).formReplies.length || null, 30_000, "the answer at the server");
    expect((await w.told()).formReplies[0]!.formID).toBe(formId);
    await until(() => resultsOf(second.lines).filter((r) => r.toolUseId === callId).length || null, 30_000, "the fresh card closed");
  }, T);

  test("a host whose first look at the server failed knows of no question, and closes no card for that", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    process.kill(readHostState(w.sessionId, w.world.hostDir)!.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 2_500)); // the daemon sees the host go
    await w.set({ failActive: 1000 }); // the new host's looks all fail
    await w.backend.deliver("conv1", "m2", "hello");
    await new Promise((r) => setTimeout(r, 3_000));
    expect(readHostState(w.sessionId, w.world.hostDir)!.pending).toEqual([]);
    expect(resultsOf(w.post.lines)).toEqual([]);
    // It reads the list at last: the form is on it, no second card, and the answer is taken.
    await w.set({ failActive: 0 });
    await until(() => w.backend.hostSnapshot("conv1")?.pending.length || null, 60_000, "the form listed");
    expect(cardsOf(w.post.lines)).toHaveLength(1);
    expect(await w.backend.deliver("conv1", "a1", w.poll(formId, { keys: ["1", "Right", "1", "Right"] }))).toBe("answered");
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(resultsOf(w.post.lines)[0]!.content).toContain("User has answered");
  }, T);
});

describe("frames that reach the daemon in one read", () => {
  test("a state from before an answer settled does not close the card ahead of the answer's own text", async () => {
    const w = await world();
    const { formId } = await open(w, "ask me [form]");
    const client = (w.backend as unknown as { live: Map<string, { client: { state: { pending: unknown[] } | null; onFrame(frame: unknown): void } }> }).live.get("conv1")!.client;
    const state = client.state as unknown as Record<string, unknown>;
    // The host's state (the form still pending, its list read) and the settle of the answer, handled in the same tick.
    client.onFrame({ type: "state", state: { ...state, listed: true } });
    client.onFrame({ type: "permission_settled", requestId: formId, by: "answer", text: "User has answered your questions: \"Which runtime?\"=\"Bun\". You can now continue with the user's answers in mind." });
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(resultsOf(w.post.lines)).toEqual([{ toolUseId: formId, content: expect.stringContaining('"Which runtime?"="Bun"') }]);
  }, T);
});

describe("the cards themselves", () => {
  const request = { requestId: "frm_1", toolName: "AskUserQuestion", toolUseId: "frm_1", input: { questions: [] }, createdAt: 1_000 };

  test("a card is written once while its form stands, and closed once", async () => {
    const w = wrote();
    const file = path.join(serveDir, "cards.json");
    const cards = new FormCards(w.post, () => {}, file);
    await cards.open("conv1", request);
    await cards.open("conv1", request);
    await new FormCards(w.post, () => {}, file).open("conv1", request); // a daemon that restarts knows the same
    expect(cardsOf(w.lines)).toHaveLength(1);
    expect(w.lines[0]).toMatchObject({ messageUuid: "opencode-form-frm_1", timestamp: 1_000 });
    await cards.close("conv1", "frm_1", "Answered");
    await cards.close("conv1", "frm_1", "Answered");
    expect(resultsOf(w.lines)).toEqual([{ toolUseId: "frm_1", content: "Answered" }]);
  });

  test("a form the host lists after its card was closed gets a new card under ids of its own, which closes in its turn and survives a restart", async () => {
    const w = wrote();
    const file = path.join(serveDir, "cards.json");
    const cards = new FormCards(w.post, () => {}, file);
    await cards.open("conv1", request);
    await cards.close("conv1", "frm_1", "by mistake");
    await cards.open("conv1", request);
    const [first, second] = cardsOf(w.lines);
    const callId = second!.toolCalls![0]!.id;
    expect(callId).not.toBe("frm_1");
    expect(second!.messageUuid).not.toBe(first!.messageUuid);
    expect(cards.formOfCall(callId)).toBe("frm_1");
    expect(cards.callIdOf("frm_1")).toBe(callId);
    // Asked again while that card stands, and by a daemon that restarted: nothing more is written.
    await cards.open("conv1", request);
    const restarted = new FormCards(w.post, () => {}, file);
    await restarted.open("conv1", request);
    expect(cardsOf(w.lines)).toHaveLength(2);
    expect(restarted.formOfCall(callId)).toBe("frm_1");
    await restarted.close("conv1", "frm_1", "Answered");
    expect(resultsOf(w.lines)).toEqual([{ toolUseId: "frm_1", content: "by mistake" }, { toolUseId: callId, content: "Answered" }]);
    expect(restarted.formOfCall(callId)).toBeUndefined();
  });

  test("a state of the host from before its session ended gives no new card to a form the end closed", async () => {
    const w = wrote();
    const cards = new FormCards(w.post, () => {}, path.join(serveDir, "cards.json"));
    await cards.open("conv1", request);
    await cards.retire("conv1", new Set(), "ended");
    await cards.open("conv1", request);
    expect(cardsOf(w.lines)).toHaveLength(1);
    expect(resultsOf(w.lines)).toEqual([{ toolUseId: "frm_1", content: CLOSED_SESSION_ENDED }]);
  });

  test("a card that could not be written is tried again, and one that could not be closed stays open for the next look", async () => {
    let down = true;
    const lines: CardLine[] = [];
    const cards = new FormCards(async (_c, more) => { if (down) throw new Error("offline"); lines.push(...more); }, () => {}, path.join(serveDir, "cards2.json"));
    await cards.open("conv1", request);
    expect(lines).toEqual([]);
    down = false;
    await cards.open("conv1", request);
    expect(cardsOf(lines)).toHaveLength(1);
    down = true;
    await cards.close("conv1", "frm_1", "Answered");
    expect(resultsOf(lines)).toEqual([]);
    down = false;
    await cards.retire("conv1", new Set());
    expect(resultsOf(lines)).toEqual([{ toolUseId: "frm_1", content: CLOSED_NOBODY_WAITS }]);
  });

  test("a card that could not be written is tried again by itself, with a growing pause, and not once its form is gone", async () => {
    const lines: CardLine[] = [];
    let failures = 2;
    const tries: number[] = [];
    const cards = new FormCards(async (_c, more) => { tries.push(Date.now()); if (failures-- > 0) throw new Error("offline"); lines.push(...more); }, () => {}, path.join(serveDir, "cards3.json"), 50);
    await cards.open("conv1", request);
    await until(() => cardsOf(lines)[0] ?? null, 10_000, "the card");
    expect(tries).toHaveLength(3);
    expect(tries[2]! - tries[1]!).toBeGreaterThanOrEqual(tries[1]! - tries[0]! - 10); // the pause does not shrink
    // A form that went away while its card was waiting is not written afterwards.
    failures = 1;
    const gone = { ...request, requestId: "frm_2", toolUseId: "frm_2" };
    await cards.open("conv1", gone);
    await cards.retire("conv1", new Set());
    await new Promise((r) => setTimeout(r, 400));
    expect(cardsOf(lines)).toHaveLength(1);
  });
});

describe("a reply typed in chat while a question is open", () => {
  test("a free-text question takes the words as its answer, and they are not sent as a message as well", async () => {
    const w = await world();
    await open(w, "name it [form-words]");
    expect(await w.backend.deliver("conv1", "m2", "Ada")).toBe("answered");
    await until(async () => (await w.told()).formReplies.length || null, 30_000, "the answer");
    expect((await w.told()).formReplies[0]!.answer).toEqual({ q0: "Ada" });
    expect(sentAs(w.sessionId, "m2")).toBeUndefined();
  }, T);

  test("a choice with words of its own takes them too", async () => {
    const w = await world();
    await open(w, "which [form-custom]");
    expect(await w.backend.deliver("conv1", "m2", "Deno")).toBe("answered");
    await until(async () => (await w.told()).formReplies.length || null, 30_000, "the answer");
    expect((await w.told()).formReplies[0]!.answer).toEqual({ q0: "Deno" });
    expect(sentAs(w.sessionId, "m2")).toBeUndefined();
  }, T);

  test("words at a form of several questions cancel it with the reason, and then go in as the person's message", async () => {
    const w = await world();
    await open(w, "ask me [form]");
    expect(await w.backend.deliver("conv1", "m2", "never mind, do it differently")).toBe("sent");
    await until(async () => (await w.told()).formCancels.length || null, 30_000, "the cancel");
    expect((await w.told()).formCancels[0]!.message).toContain("replied in chat");
    // The card closes with the words Claude's own path closes with, which are no person's answer (convex lib/askAnswer.ts NO_ANSWER).
    await until(() => resultsOf(w.post.lines).length || null, 30_000, "the card closed");
    expect(resultsOf(w.post.lines)[0]!.content).toStartWith("The user replied in chat instead of answering");
    expect(await w.api.message(w.sessionId, sentAs(w.sessionId, "m2")!)).toBe("found");
  }, T);

  test("a machine's message is held, and neither answers nor cancels the question", async () => {
    const w = await world();
    const { formId } = await open(w, "name it [form-words]");
    await expect(w.backend.deliver("conv1", "m2", "a note from a script", undefined, { machine: true })).rejects.toBeInstanceOf(SdkQuestionOpenError);
    expect(await w.api.forms(w.sessionId)).toHaveLength(1);
    expect((await w.told()).formReplies).toEqual([]);
    expect((await w.told()).formCancels).toEqual([]);
    expect(formId).toBeTruthy();
  }, T);
});
