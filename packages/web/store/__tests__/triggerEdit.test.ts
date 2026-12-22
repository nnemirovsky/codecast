// The draft's edit of a trigger mirrors the server's applyTaskUpdate: a schedule stated as it already is keeps the next
// run, and one that differs works it out again, so the row does not jump while the server answers.
import { expect, test } from "bun:test";
import { applyTriggerEdit } from "../triggerEdit";

const DAY = 86_400_000;
const world = (t: Record<string, unknown>) => ({ agentTasks: { t1: { status: "scheduled", ...t } } as Record<string, any>, foreignTriggers: {} });

test("the same recurring cadence, stated again, keeps the next run", () => {
  const d = world({ schedule_type: "recurring", interval_ms: DAY, run_at: 1234 });
  applyTriggerEdit(d, "t1", { title: "New", schedule_type: "recurring", interval_ms: DAY });
  expect(d.agentTasks.t1).toMatchObject({ title: "New", run_at: 1234, interval_ms: DAY });
});

test("another interval, a named run time or another kind of schedule works the next run out again", () => {
  const now = Date.now();
  const other = world({ schedule_type: "recurring", interval_ms: DAY, run_at: 1234 });
  applyTriggerEdit(other, "t1", { schedule_type: "recurring", interval_ms: 2 * DAY });
  expect(other.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now + 2 * DAY);
  const named = world({ schedule_type: "recurring", interval_ms: DAY, run_at: 1234 });
  applyTriggerEdit(named, "t1", { schedule_type: "recurring", interval_ms: DAY, run_at: 99 });
  expect(named.agentTasks.t1.run_at).toBe(99);
  const kind = world({ schedule_type: "once", run_at: 1234 });
  applyTriggerEdit(kind, "t1", { schedule_type: "recurring", interval_ms: DAY });
  expect(kind.agentTasks.t1).toMatchObject({ schedule_type: "recurring" });
  expect(kind.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now + DAY);
});

test("a one-off whose kind is stated again keeps its time", () => {
  const d = world({ schedule_type: "once", run_at: 5678 });
  applyTriggerEdit(d, "t1", { schedule_type: "once", title: "New" });
  expect(d.agentTasks.t1.run_at).toBe(5678);
});
