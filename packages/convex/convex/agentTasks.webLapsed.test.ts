// An edit from the web that names a run time already past (an undo or a redo that waited) must not start a run by itself.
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

describe("webUpdate and a run time that has passed", () => {
  test("a recurring trigger set back to an hourly cadence with its old past time is armed an interval from now", async () => {
    const { w, id, edit } = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 2 * D });
    const before = Date.now();
    expect(await edit({ schedule_type: "recurring", interval_ms: H, run_at: before - 4 * 60_000 })).toBe(true);
    const row = await w.row(id);
    expect(row.interval_ms).toBe(H);
    expect(row.run_at).toBeGreaterThanOrEqual(before + H);
  });

  test("a scheduled once trigger keeps its schedule when an undo names its old, past time", async () => {
    const run_at = Date.now() + 5 * D;
    const { w, id, edit } = await world({ schedule_type: "once", run_at });
    expect(await edit({ title: "Back", schedule_type: "once", run_at: Date.now() - H })).toBe(true);
    expect(await w.row(id)).toMatchObject({ title: "Back", schedule_type: "once", run_at, status: "scheduled" });
  });

  test("a paused trigger takes the past time and stays paused", async () => {
    const past = Date.now() - H;
    const { w, id, edit } = await world({ status: "paused", schedule_type: "once", run_at: Date.now() + 5 * D });
    expect(await edit({ schedule_type: "once", run_at: past })).toBe(true);
    expect(await w.row(id)).toMatchObject({ run_at: past, status: "paused" });
  });

  test("a time that is ahead is stored as named", async () => {
    const run_at = Date.now() + 9 * D;
    const { w, id, edit } = await world({ schedule_type: "once", run_at: Date.now() + D });
    await edit({ schedule_type: "once", run_at });
    expect((await w.row(id)).run_at).toBe(run_at);
  });
});
