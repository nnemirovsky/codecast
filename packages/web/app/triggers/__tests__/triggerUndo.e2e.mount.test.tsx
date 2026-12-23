// An undo and a redo of an edit to a trigger's schedule, through the form, the store, the undo engine, the dispatch and the
// server together: the row the person sees equals the row the server stores after each, and again after the server's echo.
// A restore never starts a run: a recurring run time comes back while it is ahead and moves to its next slot once it has passed,
// an event schedule has none, and a once time that is not ahead pauses. A restore that names no schedule leaves the schedule alone.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { toast } from "sonner";
import * as K from "./undoKit";

const { world, edit, undo, redo, undoOld, act, H, D, M, setSystemTime } = K;
setDefaultTimeout(60_000);
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
afterEach(() => setSystemTime());

type W = Awaited<ReturnType<typeof world>>;
/** What the row says is also what the server stores, now and after the server's echo (only after it for an undo the server judged later). */
async function agree(w: W, beforeEcho = true) {
  await w.settle();
  const first = await w.both();
  await w.echo();
  const echoed = await w.both();
  for (const r of beforeEcho ? [first, echoed] : [echoed]) {
    expect(r.errs).toEqual([]);
    expect(r.local.kind).toBe(r.server.kind);
    expect(r.local.every).toBe(r.server.every);
    expect(r.local.status).toBe(r.server.status);
    if (r.server.in_s === null) expect(r.local.in_s).toBeNull();
    else expect(Math.abs(r.local.in_s - r.server.in_s)).toBeLessThanOrEqual(5);
  }
  return echoed.server as { kind: string; every?: number; status: string; in_s: number | null };
}
const toasts = () => (toast.getHistory() as Array<{ id: string | number }>).filter((t) => t.id === "trigger-restore-paused").length;
const near = (r: { in_s: number | null }, seconds: number) => {
  expect(r.in_s!).toBeGreaterThan(seconds - 5);
  expect(r.in_s!).toBeLessThanOrEqual(seconds + 5);
};

test("a recurring trigger whose next run passed since the edit takes the next slot of its old cadence on undo, and the redo keeps its new time", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 2 * M });
  await edit(w.id, "every…", "7d");
  near(await agree(w), 7 * D / 1000);
  later(4 * M);
  await undo();
  const undone = await agree(w);
  expect(undone).toMatchObject({ kind: "recurring", every: D, status: "scheduled" });
  near(undone, D / 1000 - 120); // the slot after the one it missed, at its own time of day
  await redo();
  const redone = await agree(w);
  expect(redone).toMatchObject({ kind: "recurring", every: 7 * D, status: "scheduled" });
  near(redone, 7 * D / 1000 - 240);
});

test("a recurring trigger edited and undone at once comes back at the time it had, not an interval from now", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 9 * H });
  await edit(w.id, "every…", "2d");
  await agree(w);
  await undo();
  const r = await agree(w);
  expect(r).toMatchObject({ kind: "recurring", every: D, status: "scheduled" });
  near(r, 9 * H / 1000);
});

test("an overdue recurring trigger edited and undone takes its next slot, not a past time and not now", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() - H });
  await edit(w.id, "every…", "2d");
  await agree(w);
  await undo();
  const r = await agree(w);
  expect(r).toMatchObject({ kind: "recurring", every: D, status: "scheduled" });
  near(r, (D - H) / 1000);
});

test("a once time still ahead comes back as it was", async () => {
  const w = await world({ schedule_type: "once", run_at: Date.now() + 10 * M });
  await edit(w.id, "every…", "1d");
  await agree(w);
  later(M);
  await undo();
  const r = await agree(w);
  expect(r).toMatchObject({ kind: "once", status: "scheduled" });
  expect(r.in_s!).toBeGreaterThan(8 * 60 - 5);
});

test("a once time that passed since the edit comes back paused with the toast, and a redo that puts daily back stays paused and says so", async () => {
  const w = await world({ schedule_type: "once", run_at: Date.now() + 2 * M });
  await edit(w.id, "every…", "1d");
  await agree(w);
  const n = toasts();
  later(4 * M);
  await undo();
  expect(await agree(w)).toMatchObject({ kind: "once", status: "paused" });
  expect(toasts()).toBe(n + 1);
  await redo();
  expect(await agree(w)).toMatchObject({ kind: "recurring", every: D, status: "paused" });
  expect(toasts()).toBe(n + 2);
});

test("a once time that was already due before the edit comes back paused too, never started by the undo", async () => {
  const w = await world({ schedule_type: "once", run_at: Date.now() - H });
  await edit(w.id, "every…", "1d");
  await agree(w);
  await undo();
  const r = await agree(w);
  expect(r).toMatchObject({ kind: "once", status: "paused" });
  expect(r.in_s!).toBeLessThan(0);
});

test("an event trigger edited to a cadence comes back as an event, with no run time", async () => {
  const w = await world({ schedule_type: "event", interval_ms: undefined, run_at: undefined, event_filter: { event_type: "push" } });
  await edit(w.id, "every…", "1d");
  expect(await agree(w)).toMatchObject({ kind: "recurring" });
  await undo();
  expect(await agree(w)).toMatchObject({ kind: "event", status: "scheduled", in_s: null });
});

test("an edit to now is undone to the cadence at the time it had, and its redo pauses a once trigger instead of running it", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 3 * H });
  await edit(w.id, "now");
  expect(await agree(w)).toMatchObject({ kind: "once", status: "scheduled" });
  await undo();
  near(await agree(w), 3 * H / 1000);
  later(2 * M);
  const n = toasts();
  await redo();
  expect(await agree(w)).toMatchObject({ kind: "once", status: "paused" });
  expect(toasts()).toBe(n + 1);
});

test("an undo after a run moved the next run is not refused and brings back the time the edit replaced", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 9 * H });
  await edit(w.id, "every…", "1m");
  await agree(w);
  later(2 * M);
  await w.w.t.run((ctx: any) => ctx.db.patch(w.sid, { run_at: Date.now() + M, run_count: 1, last_run_at: Date.now() }));
  await w.echo();
  await undo();
  const r = await agree(w);
  expect(r).toMatchObject({ kind: "recurring", every: D, status: "scheduled" });
  near(r, 9 * H / 1000 - 120);
});

test("an undo made offline whose once time passes before it is sent is judged by the server, and the row follows its echo", async () => {
  const w = await world({ schedule_type: "once", run_at: Date.now() + H });
  await edit(w.id, "every…", "1d");
  await agree(w);
  w.goOffline();
  await undo();
  await w.settle();
  expect((await w.both()).local).toMatchObject({ kind: "once", status: "scheduled" });
  const n = toasts();
  later(3 * H);
  await w.goOnline();
  expect(await agree(w, false)).toMatchObject({ kind: "once", status: "paused" });
  expect(toasts()).toBe(n);
});

test("an undo from the timeline, past the keyboard's window, is refused as it is on main and changes nothing", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 9 * H });
  await edit(w.id, "every…", "2d");
  await agree(w);
  later(6 * M);
  await undo();
  expect((await w.both()).local.every).toBe(2 * D);
  await undoOld();
  await agree(w);
});

test("a plain edit of a hosted trigger, whose server snaps the run time, shows the server's time after its echo and after every later run", async () => {
  const w = await world({ schedule_type: "recurring", interval_ms: H, run_at: Date.now() + 9 * M, hosted_home: true, agent_type: "codecast" });
  await edit(w.id, "every…", "1d");
  await agree(w, false);
  later(2 * D);
  await w.w.t.run((ctx: any) => ctx.db.patch(w.sid, { run_at: Date.now() + D }));
  near(await agree(w, false), D / 1000);
});

test("an undo of an edit that left the schedule alone, on a paused trigger, says nothing", async () => {
  const w = await world({ status: "paused", schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
  const f = await K.form(w.id);
  await f.title("Other name");
  await f.save();
  await f.done();
  await agree(w);
  const n = toasts();
  await undo();
  expect(await agree(w)).toMatchObject({ kind: "recurring", every: D, status: "paused" });
  expect(toasts()).toBe(n);
});

// An undo or redo of an edit that names no schedule leaves the schedule alone: its time, its kind and its status.
const KINDS: Array<[string, Record<string, unknown>]> = [
  ["once", { schedule_type: "once", interval_ms: undefined, run_at: Date.now() + 9 * H }],
  ["recurring", { schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 9 * H }],
  ["event", { schedule_type: "event", interval_ms: undefined, run_at: undefined, event_filter: { event_type: "push" } }],
];
const EDITS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ["title", { title: "Another name" }, { title: "Daily sweep" }],
  ["agent", { agent_type: "codex" }, { agent_type: "claude" }],
  ["pin", { cc_account: "spare" }, { agent_type: "claude", cc_account: "work" }],
  ["mode", { mode: "propose" }, { mode: "apply" }],
];
for (const [kind, schedule] of KINDS) {
  for (const status of ["scheduled", "paused"]) {
    test(`an undo and a redo of a title, agent, pin and mode edit leave a ${status} ${kind} trigger's schedule alone`, async () => {
      for (const [name, change, original] of EDITS) {
        const w = await world({ ...schedule, status, title: "Daily sweep", agent_type: "claude", mode: "apply", ...original });
        const was = await agree(w);
        await act(async () => { K.st().editTrigger(w.id, change); });
        await agree(w);
        await undo();
        const undone = await agree(w);
        expect(undone, `${name} undo`).toMatchObject({ kind: was.kind, every: was.every, status: was.status });
        if (was.in_s === null) expect(undone.in_s).toBeNull();
        else near(undone, was.in_s);
        expect(K.st().agentTasks[w.id], `${name} undone`).toMatchObject(original);
        await redo();
        const redone = await agree(w);
        expect(redone, `${name} redo`).toMatchObject({ kind: was.kind, every: was.every, status: was.status });
        if (was.in_s === null) expect(redone.in_s).toBeNull();
        else near(redone, was.in_s);
        expect(K.st().agentTasks[w.id], `${name} redone`).toMatchObject(change);
      }
    });
  }
}

// A hosted routine keeps its time of day on the wall clock: a cadence edit and its undo must not move it.
test("a hosted daily routine at 09:00 edited to 7d keeps 09:00 on the undo, at once, applied a day later, and on the redo", async () => {
  const nine = new Date();
  nine.setUTCDate(nine.getUTCDate() + 1);
  nine.setUTCHours(9, 0, 0, 0);
  const at1437 = new Date(nine.getTime() - D + 5 * H + 37 * M);
  const hosted = { schedule_type: "recurring", interval_ms: D, run_at: nine.getTime(), hosted_home: true, agent_type: "codecast", cadence: { frequency: "daily", hour: 9, minute: 0, timezone: "UTC" } };
  const hhmm = async (w: W) => new Date((await w.server()).run_at).toISOString().slice(11, 16);
  for (const wait of [0, D - 5 * M]) {
    setSystemTime(at1437);
    const w = await world(hosted);
    await edit(w.id, "every…", "7d");
    await agree(w, false);
    await undo();
    if (wait) later(wait);
    await w.settle();
    expect(await hhmm(w)).toBe("09:00");
    expect((await w.server()).interval_ms).toBe(D);
    setSystemTime(at1437);
    await redo();
    await w.settle();
    expect((await w.server()).interval_ms).toBe(7 * D);
    setSystemTime();
  }
});
