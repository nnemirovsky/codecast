// What a web trigger row says of the definition it runs as, who may name one in a copy, and that an edit which states the
// schedule the trigger already has keeps its next run. A definition private to its owner is named to nobody else.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { T0, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);
const DAY = 86_400_000;
const refused = async (promise: Promise<unknown>) => ((await promise.catch((e: Error) => e)) as Error).message ?? "";
const create = (c: any, extra: Record<string, unknown>) => c.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", run_at: Date.now() + 60_000, ...extra });

/** The owner and a teammate on one team. The owner holds a private definition `auditor` (read-only) and the team holds `reviewer`. */
async function world(over: Record<string, unknown> = {}) {
  const w = await pinWorld([{ session_id: "home" }]);
  const out = await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
    for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("api_tokens", { user_id: w.ids.mate, token_hash: await hashToken(MATE_TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
    const project = await ctx.db.insert("projects", { user_id: w.ids.user, team_id: team, workspace: `team:${team}`, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
    const def = (workspace: string, name: string, fields: Record<string, unknown>) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace, short_id: `ad-${name}`, name, description: "d", created_at: 1, ...fields });
    await def(`user:${w.ids.user}`, "auditor", { agent: "claude", mode: "propose" });
    await def(`team:${team}`, "reviewer", { agent: "claude", mode: "apply" });
    const task = (fields: Record<string, unknown>) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
      schedule_type: "recurring", interval_ms: DAY, run_at: Date.now() + 3 * 3_600_000, created_by_conversation_id: w.ids.convs[0], project_id: project, project_spawn: true, ...over, ...fields,
    }));
    return { priv: await task({ agent_definition: "auditor", agent_type: undefined, short_id: "tr-1" }), shared: await task({ agent_definition: "reviewer", short_id: "tr-2" }), plain: await task({ short_id: "tr-3" }) };
  });
  return { w, ...out };
}

describe("the definition a trigger row names", () => {
  test("its owner reads the name and what it sets, and a teammate reads a team's definition the same way", async () => {
    const { w, priv, shared } = await world();
    const mine: any = await w.as.query(api.agentTasks.webGet, { id: priv });
    expect(mine).toMatchObject({ agent_definition: "auditor", definition: { name: "auditor", agent: "claude", mode: "propose" } });
    const theirs: any = await w.asMate.query(api.agentTasks.webGet, { id: shared });
    expect(theirs).toMatchObject({ agent_definition: "reviewer", definition: { name: "reviewer", mode: "apply" } });
  });

  test("a teammate who cannot read the definition gets no name of it from the trigger, in any query that returns it", async () => {
    const { w, priv } = await world();
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: priv, prompt: "Another prompt" }); // an edit snapshot holds the name too
    const answers = [
      await w.asMate.query(api.agentTasks.webGet, { id: priv }),
      await w.asMate.query(api.agentTasks.webListForConversation, { conversation_id: w.ids.convs[0] }),
      await w.asMate.query(api.agentTasks.webListRevisions, { task_id: priv }),
      await w.asMate.query(api.agentTasks.webList, {}),
    ];
    expect((answers[1] as any[]).some((r) => String(r._id) === String(priv))).toBe(true);
    expect((answers[2] as any).revisions.length).toBeGreaterThan(0);
    for (const answer of answers) expect(JSON.stringify(answer)).not.toContain("auditor");
    // Its owner still reads it, in the same four.
    expect(JSON.stringify(await w.as.query(api.agentTasks.webListRevisions, { task_id: priv }))).toContain("auditor");
  });

  test("a copy names only a definition its maker can read, and a missing one is answered like a private one", async () => {
    const { w } = await world();
    const mate = await refused(create(w.asMate, { agent_definition: "auditor" }));
    const nobody = await refused(create(w.asMate, { agent_definition: "nope" }));
    expect(mate.replace("auditor", "X")).toBe(nobody.replace("nope", "X"));
    expect(mate).toContain("There is no agent definition named");
    const own: any = await create(w.as, { agent_definition: "auditor", mode: "apply" });
    expect(await w.row(own.id)).toMatchObject({ agent_definition: "auditor" });
    expect((await w.row(own.id)).agent_type).toBeUndefined();
    const team: any = await create(w.asMate, { agent_definition: "reviewer", agent_type: "claude" });
    expect(await w.row(team.id)).toMatchObject({ agent_definition: "reviewer", agent_type: "claude" });
  });

  test("a copy keeps the read-only the definition sets, and a client that cannot hold it is refused", async () => {
    const { w } = await world();
    const text = await refused(create(w.as, { agent_definition: "auditor", agent_type: "codex", mode: "apply" }));
    expect(text).toContain('the definition "auditor" is read-only');
  });
});

describe("an edit that states the schedule it has", () => {
  const nextRun = async (w: any, id: any) => (await w.row(id)).run_at as number;

  test("keeps the next run from the web and from the command line, and an edit of the schedule works it out again", async () => {
    const { w, shared } = await world();
    const before = await nextRun(w, shared);
    // The form sends its cadence back with a new title: nothing about the schedule changed.
    expect(await w.as.mutation(api.agentTasks.webUpdate, { task_id: shared, title: "Renamed", schedule_type: "recurring", interval_ms: DAY })).toBe(true);
    expect(await nextRun(w, shared)).toBe(before);
    expect((await w.row(shared)).title).toBe("Renamed");
    // `cast trigger update --every 1d`, and the same from a teammate who manages it.
    await w.as.mutation(api.agentTasks.updateTask, { api_token: "m".repeat(64), task_id: shared, schedule_type: "recurring", interval_ms: DAY, prompt: "Another prompt" });
    await w.asMate.mutation(api.agentTasks.webUpdate, { task_id: shared, schedule_type: "recurring", interval_ms: DAY, title: "Again" });
    expect(await nextRun(w, shared)).toBe(before);
    // Another interval is a schedule edit: the next run is an interval from now.
    const now = Date.now();
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: shared, schedule_type: "recurring", interval_ms: 2 * DAY });
    const moved = await nextRun(w, shared);
    expect(moved).toBeGreaterThanOrEqual(now + 2 * DAY);
    expect(moved).toBeLessThan(now + 2 * DAY + 60_000);
    // A run time named with the same interval is a schedule edit too (`--every 2d --at ...`).
    const at = Date.now() + 5 * 3_600_000;
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: shared, schedule_type: "recurring", interval_ms: 2 * DAY, run_at: at });
    expect(await nextRun(w, shared)).toBe(at);
  });

  test("a one-off keeps its time when its kind is restated, and a recurring one turned into another kind gets a new one", async () => {
    const { w } = await world({ schedule_type: "once", interval_ms: undefined });
    const once: any = (await w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect())).find((t: any) => t.short_id === "tr-3");
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: once._id, schedule_type: "once", title: "Renamed" });
    expect(await nextRun(w, once._id)).toBe(once.run_at);
    const at = Date.now() + 7 * 3_600_000;
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: once._id, schedule_type: "once", run_at: at });
    expect(await nextRun(w, once._id)).toBe(at);
    const now = Date.now();
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: once._id, schedule_type: "recurring", interval_ms: DAY });
    expect(await nextRun(w, once._id)).toBeGreaterThanOrEqual(now + DAY);
  });
});
