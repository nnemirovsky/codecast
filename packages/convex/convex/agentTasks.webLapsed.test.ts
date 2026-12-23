// A person's edit that names a time already past means "run it" (the form's "now"). Only a restore (an undo or a redo, which says so with restore) must not start a run by itself.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const H = 3_600_000;
const D = 24 * H;

async function world(task: Record<string, unknown>) {
  const w = await pinWorld([]);
  const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, task)));
  const edit = (fields: Record<string, unknown>) => w.as.mutation(api.agentTasks.webUpdate, { task_id: id, ...fields });
  return { w, id, edit };
}

describe("an edit that names a time that has passed", () => {
  test("\"now\" from a once trigger runs it: the stored time is the named one", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + 5 * D });
    const now = Date.now() - 20;
    expect(await edit({ schedule_type: "once", run_at: now })).toBe(true);
    expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: now, status: "scheduled" });
  });
  test("\"now\" from a recurring trigger makes it a once trigger due now", async () => {
    const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
    const now = Date.now() - 20;
    await edit({ schedule_type: "once", run_at: now });
    expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: now });
  });
  test("\"now\" from an event trigger makes it due now", async () => {
    const { w, id, edit } = await world({ schedule_type: "event", interval_ms: undefined, run_at: undefined });
    const now = Date.now() - 20;
    await edit({ schedule_type: "once", run_at: now });
    expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: now, status: "scheduled" });
  });
  test("\"now\" from a paused trigger takes the time and stays paused", async () => {
    const { w, id, edit } = await world({ status: "paused", schedule_type: "once", run_at: Date.now() + 5 * D });
    const now = Date.now() - 20;
    await edit({ schedule_type: "once", run_at: now });
    expect(await w.row(id)).toMatchObject({ run_at: now, status: "paused" });
  });
  test("an older client's \"now\" is the same call and the same result", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    const now = Date.now();
    await edit({ schedule_type: "once", run_at: now, prompt: "go" });
    expect(await w.row(id)).toMatchObject({ run_at: now, prompt: "go", status: "scheduled" });
  });
  test("a recurring trigger set to an hourly cadence with a past time keeps that time: it is due", async () => {
    const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 2 * D });
    const at = Date.now() - 4 * 60_000;
    expect(await edit({ schedule_type: "recurring", interval_ms: H, run_at: at })).toBe(true);
    expect(await w.row(id)).toMatchObject({ interval_ms: H, run_at: at });
  });
});

describe("a restore of a schedule", () => {
  test("a recurring one keeps a time that is ahead and takes the next slot of its cadence once it has passed", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    const ahead = Date.now() + 5 * H;
    expect(await edit({ schedule_type: "recurring", interval_ms: H, run_at: ahead, restore: true })).toBe(true);
    expect(await w.row(id)).toMatchObject({ schedule_type: "recurring", interval_ms: H, status: "scheduled", run_at: ahead });
    const missed = Date.now() - 150 * 60_000;
    await edit({ schedule_type: "recurring", interval_ms: H, run_at: missed, restore: true });
    expect((await w.row(id)).run_at).toBe(missed + 3 * H);
  });
  test("a recurring one sent with no time is armed an interval from now", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() - 3 * H });
    const before = Date.now();
    await edit({ schedule_type: "recurring", interval_ms: H, restore: true });
    expect((await w.row(id)).run_at).toBeGreaterThanOrEqual(before + H);
  });
  test("a restore that names no schedule leaves the time and the status of a once, a recurring and a paused trigger alone", async () => {
    for (const fields of [{ schedule_type: "once", run_at: Date.now() + 9 * H }, { schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 9 * H }, { status: "paused", schedule_type: "once", run_at: Date.now() + 9 * H }]) {
      const { w, id, edit } = await world(fields);
      await edit({ title: "Back", cc_account: "", mode: "apply", restore: true });
      expect(await w.row(id)).toMatchObject({ ...fields, title: "Back" });
    }
  });
  test("an event one has no run time", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    await edit({ schedule_type: "event", event_filter: { event_type: "push" }, restore: true });
    expect(await w.row(id)).toMatchObject({ schedule_type: "event", status: "scheduled" });
  });
  test("a once one whose time is not ahead comes back paused, whether it was due before the edit or not, and nothing runs by itself", async () => {
    for (const at of [Date.now() - 1_000, Date.now() - 3 * H]) {
      const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
      expect(await edit({ schedule_type: "once", run_at: at, restore: true })).toBe(true);
      expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: at, status: "paused" });
      const due = await w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect());
      expect(due.filter((r: any) => r.status === "scheduled")).toHaveLength(0);
    }
  });
  test("a once one sent with no time comes back paused at now", async () => {
    const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
    await edit({ schedule_type: "once", restore: true });
    expect(await w.row(id)).toMatchObject({ schedule_type: "once", status: "paused" });
  });
  test("a restore the server refuses pauses nothing", async () => {
    const { w, id, edit } = await world({ status: "completed", schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
    expect(await edit({ schedule_type: "once", run_at: Date.now() - 1_000, restore: true })).toBe(false);
    expect(await w.row(id)).toMatchObject({ status: "completed", schedule_type: "recurring" });
  });
  test("a paused one takes the time and stays paused", async () => {
    const { w, id, edit } = await world({ status: "paused", schedule_type: "once", run_at: Date.now() + 5 * D });
    const at = Date.now() - 1_000;
    await edit({ schedule_type: "once", run_at: at, restore: true });
    expect(await w.row(id)).toMatchObject({ run_at: at, status: "paused" });
  });
  test("a time that is ahead is stored as named", async () => {
    const run_at = Date.now() + 9 * D;
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    await edit({ schedule_type: "once", run_at, restore: true });
    expect(await w.row(id)).toMatchObject({ run_at, status: "scheduled" });
  });
});

describe("the dispatch the store sends an edit through", () => {
  const send = (w: any, action: string, id: unknown, fields: Record<string, unknown>, result?: unknown) => w.as.mutation(api.dispatch.dispatch, { action, args: [id, fields], ...(result !== undefined && { result }) });

  for (const action of ["editTrigger", "editTriggerChecked"]) {
    test(`${action}: a plain "now" runs it, an undo's restore flag and a redo's answer make it a restore that pauses`, async () => {
      const { w, id } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
      const past = Date.now() - 1_000;
      await send(w, action, id, { schedule_type: "once", run_at: past });
      expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: past, status: "scheduled" });
      await w.t.run((ctx: any) => ctx.db.patch(id, { schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D, status: "scheduled" }));
      await send(w, action, id, { schedule_type: "once", run_at: past, restore: true }); // an undo
      expect(await w.row(id)).toMatchObject({ run_at: past, status: "paused" });
      await w.t.run((ctx: any) => ctx.db.patch(id, { schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D, status: "scheduled" }));
      await send(w, action, id, { schedule_type: "once", run_at: past }, { restore: true }); // a redo: the store's answer to the send
      expect(await w.row(id)).toMatchObject({ run_at: past, status: "paused" });
    });
  }
});
