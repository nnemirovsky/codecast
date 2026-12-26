import { afterEach, describe, expect, test } from "bun:test";
import { finishBackends } from "./originator.testkit";
import { world } from "./noMemory.world.testkit";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL } from "./lib/noMemory";

afterEach(finishBackends);

// A new session reads the tree it starts in, and whoever starts it writes its prompt. So an agent
// starts one only under a session it may read itself. A person may start one anywhere.

type World = Awaited<ReturnType<typeof world>>;
const row = (w: World, id: unknown) => w.t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
const count = (w: World, table: string) => w.t.run(async (ctx: any) => (await ctx.db.query(table).collect()).length) as Promise<number>;
const read = async (w: World, target: unknown, by: string) => (await w.call("/cli/read", { conversation_id: String(target) }, by)).status;

/** Each call that starts a session, or arms one, under a session it names. */
const STARTS: [string, string, Record<string, unknown>, string][] = [
  ["/cli/spawn", "parent_session", { prompt: "go", project_path: "/repo" }, "conversations"],
  ["/cli/spawn", "spawner_session", { prompt: "go", project_path: "/repo" }, "conversations"],
  ["/cli/spawn", "handoff_from_session", { prompt: "go", project_path: "/repo" }, "conversations"],
  ["/cli/workflow-runs/create", "spawner_session", { workflow_name: "x", project_path: "/repo" }, "workflow_runs"],
  ["/cli/tasks/create", "created_by_session_ref", { title: "t", prompt: "go", schedule_type: "once", run_at: 1 }, "agent_tasks"],
];

describe("a start under a session it names", () => {
  for (const [path, field, body, table] of STARTS) {
    test(`${path} ${field}: refused to an agent that may not read that session, in both directions`, async () => {
      const w = await world();
      const before = await count(w, table);
      const underQuiet = await w.call(path, { ...body, [field]: "sess-quiet" }, "sess-other");
      expect([underQuiet.status, underQuiet.body.error]).toEqual([403, NO_MEMORY_TARGET_REFUSAL]);
      const underOther = await w.call(path, { ...body, [field]: "sess-other" }, "sess-quiet");
      expect([underOther.status, underOther.body.error]).toEqual([403, NO_MEMORY_CALLER_REFUSAL]);
      expect(await count(w, table)).toBe(before);
    });

    test(`${path} ${field}: goes under the agent's own session, and for a person under any`, async () => {
      const w = await world();
      const before = await count(w, table);
      for (const [target, by] of [["sess-quiet", "sess-quiet"], ["sess-other", "sess-other"], ["sess-quiet", undefined], ["sess-other", undefined]] as const) {
        const out = await w.call(path, { ...body, [field]: target }, by);
        expect([out.status, out.body?.error], `${target} by ${by ?? "a person"}`).toEqual([200, undefined]);
      }
      expect(await count(w, table)).toBeGreaterThanOrEqual(before + 4);
    });
  }

  test("a trigger is not moved under a session its caller may not read", async () => {
    const w = await world();
    const made = await w.call("/cli/tasks/create", { title: "t", prompt: "go", schedule_type: "once", run_at: 1, created_by_session_ref: "sess-other" }, "sess-other");
    const move = (by?: string) => w.call("/cli/tasks/update", { task_id: made.body.task_id, created_by_session_ref: "sess-quiet" }, by);
    expect((await move("sess-other")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    expect(String((await row(w, made.body.task_id)).created_by_conversation_id)).toBe(String(w.other));
    expect((await move()).status).toBe(200);
    expect(String((await row(w, made.body.task_id)).created_by_conversation_id)).toBe(String(w.quiet));
  });

  test("a child a person starts under a session without memory reads it, and has its flag", async () => {
    const w = await world();
    const child = (await w.call("/cli/spawn", { prompt: "go", project_path: "/repo", parent_session: "sess-quiet" })).body.conversation_id;
    const { session_id, no_memory } = await row(w, child);
    expect(no_memory).toBe(true);
    expect(await read(w, w.quiet, session_id)).toBe(200);
  });
});

describe("a start under a session the server picks", () => {
  /** A task on a plan `maker` made. */
  const taskOf = (w: World, maker: unknown) =>
    w.t.run(async (ctx: any) => {
      const base = { user_id: w.ana, workspace: `user:${w.ana}`, status: "active", created_at: 1, updated_at: 1 };
      const plan = await ctx.db.insert("plans", { ...base, short_id: "pl-9", title: "Plan", source: "human", created_from_conversation_id: maker });
      await ctx.db.insert("tasks", { ...base, short_id: "ct-9", title: "Work", task_type: "task", priority: "medium", status: "open", source: "human", project_path: "/repo", plan_id: plan });
    });
  const spawn = async (w: World, by?: string) => {
    const out = await w.call("/cli/work/spawn", { short_id: "ct-9" }, by);
    expect([out.status, out.body?.error]).toEqual([200, undefined]);
    return row(w, out.body.conversationId);
  };

  test("a worker nests under the maker of its plan when its caller may read that one", async () => {
    for (const by of ["sess-quiet", undefined]) {
      const w = await world();
      await taskOf(w, w.quiet);
      const worker = await spawn(w, by);
      expect(String(worker.parent_conversation_id)).toBe(String(w.quiet));
      expect(worker.no_memory).toBe(true);
    }
  });

  test("an ordinary agent's worker does not nest under a session without memory, and cannot read it", async () => {
    const w = await world();
    await taskOf(w, w.quiet);
    const worker = await spawn(w, "sess-other");
    expect(worker.parent_conversation_id).toBeUndefined();
    expect(worker.no_memory).toBeUndefined();
    expect(await read(w, w.quiet, worker.session_id)).toBe(403);
  });

  test("a worker of a session without memory has its flag on another session's plan, and only the one that started it reads it", async () => {
    const w = await world();
    await taskOf(w, w.other);
    const worker = await spawn(w, "sess-quiet");
    expect(worker.parent_conversation_id).toBeUndefined();
    expect(worker.no_memory).toBe(true);
    expect(await read(w, w.other, worker.session_id)).toBe(403);
    expect(await read(w, worker._id, "sess-quiet")).toBe(200);
    expect(await read(w, worker._id, "sess-other")).toBe(403);
  });

  test("a run an agent without memory starts with no spawner is still its own, stations included", async () => {
    const w = await world();
    const run = (await w.call("/cli/workflow-runs/create", { workflow_name: "x", project_path: "/repo", no_subject: true }, "sess-quiet")).body;
    expect(run.spawner_conversation_id).toBeNull();
    const log = await row(w, run.primary_conversation_id);
    expect(log.no_memory).toBe(true);
    const station = await w.call("/cli/spawn", { prompt: "go", project_path: "/repo", parent_session: log.session_id, workflow_station: true }, "sess-quiet");
    expect(station.status).toBe(200);
    expect(await read(w, station.body.conversation_id, "sess-quiet")).toBe(200);
    expect(await read(w, station.body.conversation_id, "sess-other")).toBe(403);
    const plain = (await w.call("/cli/workflow-runs/create", { workflow_name: "x", project_path: "/repo", no_subject: true }, "sess-other")).body;
    const plainLog = await row(w, plain.primary_conversation_id);
    expect([plainLog.no_memory, plainLog.spawned_by_conversation_id]).toEqual([undefined, undefined]);
  });
});
