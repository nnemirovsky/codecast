// A person's edit that names a time already past means "run it" (the form's "now"). Only a restore (an undo or a redo, which says so with restored_at) must not start a run by itself.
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

describe("a restore (restored_at) of a schedule whose time is no longer ahead", () => {
  test("a recurring one that was ahead at the edit is armed an interval from now", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    const before = Date.now();
    expect(await edit({ schedule_type: "recurring", interval_ms: H, run_at: before - 60_000, restored_at: before - 120_000 })).toBe(true);
    const row = await w.row(id);
    expect(row).toMatchObject({ schedule_type: "recurring", interval_ms: H, status: "scheduled" });
    expect(row.run_at).toBeGreaterThanOrEqual(before + H);
  });
  test("a recurring one that was overdue at the edit is armed at its own next slot", async () => {
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    const now = Date.now();
    const at = now - 150 * 60_000;
    await edit({ schedule_type: "recurring", interval_ms: H, run_at: at, restored_at: now - 90 * 60_000 });
    const row = await w.row(id);
    expect(row.run_at).toBe(at + 3 * H);
    expect(row.status).toBe("scheduled");
  });
  test("a once one whose time was ahead at the edit comes back paused, and nothing runs by itself", async () => {
    const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
    const at = Date.now() - 1_000;
    expect(await edit({ schedule_type: "once", run_at: at, restored_at: at - 60_000 })).toBe(true);
    expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: at, status: "paused" });
    const due = await w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect());
    expect(due.filter((r: any) => r.status === "scheduled")).toHaveLength(0);
  });
  test("a once one that was already due at the edit comes back due, as it was", async () => {
    const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
    const at = Date.now() - 3 * H;
    await edit({ schedule_type: "once", run_at: at, restored_at: Date.now() - H });
    expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: at, status: "scheduled" });
  });
  test("a paused one takes the time and stays paused", async () => {
    const { w, id, edit } = await world({ status: "paused", schedule_type: "once", run_at: Date.now() + 5 * D });
    const at = Date.now() - 1_000;
    await edit({ schedule_type: "once", run_at: at, restored_at: at - 60_000 });
    expect(await w.row(id)).toMatchObject({ run_at: at, status: "paused" });
  });
  test("a time that is ahead is stored as named", async () => {
    const run_at = Date.now() + 9 * D;
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    await edit({ schedule_type: "once", run_at, restored_at: Date.now() - 5 });
    expect(await w.row(id)).toMatchObject({ run_at, status: "scheduled" });
  });
});

describe("the dispatch the store sends an edit through", () => {
  const send = (w: any, action: string, id: unknown, fields: Record<string, unknown>, result?: unknown) => w.as.mutation(api.dispatch.dispatch, { action, args: [id, fields], ...(result !== undefined && { result }) });

  for (const action of ["editTrigger", "editTriggerChecked"]) {
    test(`${action}: a plain "now" runs it, an undo's restored_at and a redo's answer make it a restore that pauses`, async () => {
      const { w, id } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D });
      const past = Date.now() - 1_000;
      await send(w, action, id, { schedule_type: "once", run_at: past });
      expect(await w.row(id)).toMatchObject({ schedule_type: "once", run_at: past, status: "scheduled" });
      await w.t.run((ctx: any) => ctx.db.patch(id, { schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D, status: "scheduled" }));
      await send(w, action, id, { schedule_type: "once", run_at: past, restored_at: past - 60_000 }); // an undo
      expect(await w.row(id)).toMatchObject({ run_at: past, status: "paused" });
      await w.t.run((ctx: any) => ctx.db.patch(id, { schedule_type: "recurring", interval_ms: D, run_at: Date.now() + D, status: "scheduled" }));
      await send(w, action, id, { schedule_type: "once", run_at: past }, { restored_at: past - 60_000 }); // a redo: the store's answer to the send
      expect(await w.row(id)).toMatchObject({ run_at: past, status: "paused" });
    });
  }
});
