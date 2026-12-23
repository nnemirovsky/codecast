// The draft's edit of a trigger mirrors the server's applyTaskUpdate: a schedule stated as it already is keeps the next
// run, and one that differs works it out again, so the row does not jump while the server answers.
import { expect, test } from "bun:test";
import { applyTriggerEdit, runTriggerEdit } from "../triggerEdit";

const DAY = 86_400_000;
const world = (t: Record<string, unknown>) => ({ agentTasks: { t1: { status: "scheduled", ...t } } as Record<string, any>, foreignTriggers: {} });

const AHEAD = Date.now() + 3 * 3_600_000;

test("the same recurring cadence, stated again, keeps the next run", () => {
  const d = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  applyTriggerEdit(d, "t1", { title: "New", schedule_type: "recurring", interval_ms: DAY });
  expect(d.agentTasks.t1).toMatchObject({ title: "New", run_at: AHEAD, interval_ms: DAY });
});

test("a cadence stated again keeps no next run for a paused trigger, a lapsed one or an event", () => {
  const now = Date.now();
  const paused = world({ status: "paused", schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  applyTriggerEdit(paused, "t1", { schedule_type: "recurring", interval_ms: DAY });
  expect(paused.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now + DAY);
  const lapsed = world({ schedule_type: "once", run_at: now - 1000 });
  applyTriggerEdit(lapsed, "t1", { schedule_type: "once" });
  expect(lapsed.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now);
  const event = world({ schedule_type: "event", run_at: undefined });
  applyTriggerEdit(event, "t1", { schedule_type: "event", event_filter: { event_type: "push" } as any });
  expect(event.agentTasks.t1.schedule_type).toBe("event");
});

test("another interval, a named run time or another kind of schedule works the next run out again", () => {
  const now = Date.now();
  const other = world({ schedule_type: "recurring", interval_ms: DAY, run_at: 1234 });
  applyTriggerEdit(other, "t1", { schedule_type: "recurring", interval_ms: 2 * DAY });
  expect(other.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now + 2 * DAY);
  const named = world({ schedule_type: "recurring", interval_ms: DAY, run_at: 1234 });
  applyTriggerEdit(named, "t1", { schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD + 99 });
  expect(named.agentTasks.t1.run_at).toBe(AHEAD + 99);
  const kind = world({ schedule_type: "once", run_at: 1234 });
  applyTriggerEdit(kind, "t1", { schedule_type: "recurring", interval_ms: DAY });
  expect(kind.agentTasks.t1).toMatchObject({ schedule_type: "recurring" });
  expect(kind.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now + DAY);
});

test("a one-off whose kind is stated again keeps its time", () => {
  const d = world({ schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(d, "t1", { schedule_type: "once", title: "New" });
  expect(d.agentTasks.t1.run_at).toBe(AHEAD);
});

test("a plain edit naming a time that has passed (the form's \"now\") is applied as it is, from every kind of schedule", () => {
  const now = Date.now() - 20;
  for (const t of [{ schedule_type: "once", run_at: AHEAD }, { schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD }, { schedule_type: "event", run_at: undefined }]) {
    const d = world(t);
    applyTriggerEdit(d, "t1", { schedule_type: "once", run_at: now });
    expect(d.agentTasks.t1).toMatchObject({ schedule_type: "once", run_at: now, status: "scheduled" });
  }
  const paused = world({ status: "paused", schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(paused, "t1", { schedule_type: "once", run_at: now });
  expect(paused.agentTasks.t1).toMatchObject({ status: "paused", run_at: now });
});

test("a plain edit that names a past time on a recurring schedule keeps the time as named", () => {
  const past = Date.now() - 150 * 60_000;
  const d = world({ schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(d, "t1", { schedule_type: "recurring", interval_ms: 3_600_000, run_at: past });
  expect(d.agentTasks.t1).toMatchObject({ schedule_type: "recurring", run_at: past, status: "scheduled" });
});

test("a restore starts nothing: a recurring one keeps a time ahead and takes its next slot after one that passed, a once time not ahead pauses a scheduled trigger, a paused one takes the time", () => {
  const now = Date.now();
  const past = now - 4 * 60_000;
  const recurring = world({ schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(recurring, "t1", { schedule_type: "recurring", interval_ms: 3_600_000, run_at: past }, true);
  expect(recurring.agentTasks.t1.run_at).toBe(past + 3_600_000); // the next slot of the old cadence
  const kept = world({ schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(kept, "t1", { schedule_type: "recurring", interval_ms: 3_600_000, run_at: AHEAD }, true);
  expect(kept.agentTasks.t1.run_at).toBe(AHEAD); // a time still ahead comes back as it was
  const unarmed = world({ schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(unarmed, "t1", { schedule_type: "recurring", interval_ms: 3_600_000 }, true);
  expect(unarmed.agentTasks.t1.run_at).toBeGreaterThanOrEqual(now + 3_600_000);
  const once = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  applyTriggerEdit(once, "t1", { schedule_type: "once", run_at: past }, true);
  expect(once.agentTasks.t1).toMatchObject({ schedule_type: "once", run_at: past, status: "paused" });
  const paused = world({ status: "paused", schedule_type: "once", run_at: AHEAD });
  applyTriggerEdit(paused, "t1", { schedule_type: "once", run_at: past }, true);
  expect(paused.agentTasks.t1).toMatchObject({ status: "paused", run_at: past });
});

test("an edit sent again (a redo) is a restore, and says so to the server in its answer", () => {
  const fields = { schedule_type: "once" as const, run_at: Date.now() + 60_000 };
  const d = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  expect(runTriggerEdit(d, "t1", fields)).toBe(true);
  expect(d.agentTasks.t1.status).toBe("scheduled");
  // the time passes, then the same fields come back from the redo stack
  fields.run_at = Date.now() - 4 * 60_000;
  expect(runTriggerEdit(d, "t1", fields)).toEqual({ restore: true });
  expect(d.agentTasks.t1).toMatchObject({ status: "paused", run_at: fields.run_at });
  // an undo carries the flag and answers plainly
  expect(runTriggerEdit(world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD }), "t1", { schedule_type: "once", run_at: fields.run_at, restore: true })).toBe(true);
});

test("a redo of 'now' pauses the trigger instead of running it", () => {
  const fields = { schedule_type: "once" as const, run_at: Date.now() };
  const d = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  runTriggerEdit(d, "t1", fields);
  expect(d.agentTasks.t1.status).toBe("scheduled");
  expect(runTriggerEdit(d, "t1", fields)).toEqual({ restore: true });
  expect(d.agentTasks.t1.status).toBe("paused");
});

test("an empty agent hands the agent back to the definition the row names, and is claude for a row with none", () => {
  const named = world({ agent_type: "codex", agent_definition: "d" });
  applyTriggerEdit(named, "t1", { agent_type: "" });
  expect(named.agentTasks.t1.agent_type).toBeUndefined();
  const bare = world({ agent_type: "codex" });
  applyTriggerEdit(bare, "t1", { agent_type: "" });
  expect(bare.agentTasks.t1.agent_type).toBe("claude");
});

test("a run time named with a cadence stated again is set as named, and an interval or a time alone changes only itself", () => {
  const restated = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  applyTriggerEdit(restated, "t1", { schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD + 5 * 60_000 });
  expect(restated.agentTasks.t1.run_at).toBe(AHEAD + 5 * 60_000);
  const interval = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  applyTriggerEdit(interval, "t1", { interval_ms: 2 * DAY });
  expect(interval.agentTasks.t1).toMatchObject({ interval_ms: 2 * DAY, run_at: AHEAD, schedule_type: "recurring" });
  const time = world({ schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD });
  applyTriggerEdit(time, "t1", { run_at: AHEAD + 60_000 });
  expect(time.agentTasks.t1).toMatchObject({ interval_ms: DAY, run_at: AHEAD + 60_000 });
});

test("a restore that names no schedule (a title, an agent, a pin, a mode) leaves the time and the status alone", () => {
  for (const t of [{ schedule_type: "once", run_at: AHEAD }, { schedule_type: "recurring", interval_ms: DAY, run_at: AHEAD }, { schedule_type: "event" }, { status: "paused", schedule_type: "once", run_at: AHEAD }]) {
    const d = world(t);
    const before = { ...d.agentTasks.t1 };
    runTriggerEdit(d, "t1", { title: "Back", agent_type: "claude", cc_account: "", mode: "apply", restore: true });
    expect(d.agentTasks.t1).toMatchObject({ ...before, title: "Back" });
  }
});
