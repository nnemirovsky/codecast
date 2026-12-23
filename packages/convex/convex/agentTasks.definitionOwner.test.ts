// A trigger's definition is read the way its RUN reads it (as its owner), and told to a viewer only when that very
// definition is theirs to read. A teammate learns nothing of a pin or a definition from what an edit answers or what a
// failed run's summary says, and a paused trigger an edit gave a cadence still waits an interval after it is resumed.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { failureForArmingSession, readableDefinitions } from "./lib/agentTaskPins";
import { TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);
const DAY = 86_400_000;
const answer = async (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.message);

async function world() {
  const w = await pinWorld([{ session_id: "home" }]);
  const x = await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
    for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
    const project = await ctx.db.insert("projects", { user_id: w.ids.user, team_id: team, workspace: `team:${team}`, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
    return { team, project };
  });
  let n = 0;
  const def = (workspace: string, name: string, fields: Record<string, unknown>, user = w.ids.user) =>
    w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: user, workspace, short_id: `ad-${name}-${++n}`, name, description: "d", created_at: 1, ...fields }));
  const task = (fields: Record<string, unknown>) =>
    w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { schedule_type: "recurring", interval_ms: DAY, run_at: Date.now() + 3 * 3_600_000, created_by_conversation_id: w.ids.convs[0], project_id: x.project, project_spawn: true, ...fields })));
  return { w, ...x, def, task };
}

describe("a paused trigger that is given a cadence", () => {
  test("waits an interval after it is resumed, however old its run time was", async () => {
    const { w, task } = await world();
    for (const [i, run_at] of [undefined, Date.now() - DAY, Date.now() + 3_600_000].entries()) {
      const id = await task({ status: "paused", run_at, short_id: `tr-${i + 1}` });
      await w.as.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, schedule_type: "recurring", interval_ms: DAY });
      await w.as.mutation(api.agentTasks.resumeTask, { api_token: TOKEN, task_id: id });
      expect(((await w.row(id)).run_at - Date.now()) / 3_600_000).toBeGreaterThan(23);
    }
  });

  test("a scheduled one that restates its cadence keeps its next run", async () => {
    const { w, task } = await world();
    const run_at = Date.now() + 5 * 3_600_000;
    const id = await task({ run_at });
    await w.as.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, schedule_type: "recurring", interval_ms: DAY });
    expect((await w.row(id)).run_at).toBe(run_at);
  });
});

describe("two definitions of one name", () => {
  test("the owner's resolves it, and a teammate reads it only when it is theirs to read", async () => {
    const { w, team, def, task } = await world();
    await def(`user:${w.ids.user}`, "audit", { agent: "claude", mode: "apply" }); // what the owner's runs use
    await def(`team:${team}`, "audit", { agent: "claude", mode: "propose" });
    const id = await task({ agent_definition: "audit", agent_type: undefined });
    expect(((await w.as.query(api.agentTasks.webGet, { id })) as any).definition).toMatchObject({ name: "audit", mode: "apply" });
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(mate.definition).toBeUndefined(); // the owner's is private: the team's of that name is not the one that runs
    expect(mate.agent_definition).toBeUndefined();
    expect(mate.definition_private).toBe(true);
    expect(mate.definition_private_mode).toBe("apply"); // the owner's mode, told without the name
  });

  test("a teammate is told a private definition makes the run read-only, and not which definition", async () => {
    const { w, def, task } = await world();
    await def(`user:${w.ids.user}`, "secretdef", { agent: "claude", mode: "propose" });
    const id = await task({ agent_definition: "secretdef", agent_type: undefined, mode: "apply" });
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(mate).toMatchObject({ definition_private: true, definition_private_mode: "propose" });
    expect(JSON.stringify(mate)).not.toContain("secretdef");
    expect(((await w.as.query(api.agentTasks.webGet, { id })) as any).definition_private_mode).toBeUndefined();
  });

  test("a teammate's own definition of that name is not what the owner's trigger runs as", async () => {
    const { w, def, task } = await world();
    await def(`user:${w.ids.user}`, "sec", { agent: "codex", mode: "apply" });
    await def(`user:${w.ids.mate}`, "sec", { agent: "claude", mode: "propose" }, w.ids.mate);
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id: await task({ agent_definition: "sec", agent_type: undefined }) });
    expect(mate.definition).toBeUndefined();
    expect(JSON.stringify(mate)).not.toContain('"sec"');
  });

  test("a copy reads the name the way its maker's runs will, and says so when that differs", async () => {
    const { w, team, def, task } = await world();
    await def(`team:${team}`, "audit", { agent: "claude", mode: "propose" });
    await def(`user:${w.ids.mate}`, "audit", { agent: "codex", mode: "apply" }, w.ids.mate);
    const id = await task({ agent_definition: "audit", agent_type: undefined });
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(mate.definition).toMatchObject({ name: "audit", mode: "propose" });
    expect(mate.viewer_definition).toMatchObject({ name: "audit", agent: "codex", mode: "apply" });
    const owner: any = await w.as.query(api.agentTasks.webGet, { id });
    expect(owner.viewer_definition).toBeUndefined();
  });
});

describe("a copy that reads the name as its maker does", () => {
  test("says nothing of a definition of its own when it is the same one", async () => {
    const { w, team, def, task } = await world();
    await def(`team:${team}`, "audit", { agent: "claude", mode: "propose" });
    const id = await task({ agent_definition: "audit", agent_type: undefined });
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(mate.definition).toMatchObject({ name: "audit", mode: "propose" });
    expect("viewer_definition" in mate).toBe(false);
  });
});

describe("what a teammate can learn of a pin or a definition", () => {
  test("an edit that names a pin or a definition is answered the same whether the guess is right", async () => {
    const { w, def, task } = await world();
    await def(`user:${w.ids.user}`, "secretdef", { agent: "claude", mode: "apply" });
    const id = await task({ cc_account: "work", agent_definition: "secretdef" });
    const edit = (args: Record<string, unknown>) => answer(w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, ...args }));
    expect(await edit({ cc_account: "home" })).toBe(await edit({ cc_account: "work" }));
    expect(await edit({ agent_definition: "zzz" })).toBe(await edit({ agent_definition: "secretdef" }));
    expect(await edit({ cc_account: "work" })).toContain("Only the trigger's owner");
    expect(await edit({ agent_definition: "secretdef" })).toContain("Only the trigger's owner");
  });

  test("an unchanged agent sent back by a teammate is refused without naming a definition", async () => {
    const { w, def, task } = await world();
    const secret = await def(`user:${w.ids.user}`, "secretdef", { agent: "claude", mode: "apply" });
    const id = await task({ agent_type: "codex", agent_definition: "secretdef" });
    await w.t.run((ctx: any) => ctx.db.patch(secret, { mode: "propose" }));
    const said = await answer(w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "codex" }));
    expect(said).toContain("Only the trigger's owner");
    expect(said).not.toContain("secretdef");
  });

  test("a failed run's summary names no definition to anyone but the owner, even one the trigger no longer names", async () => {
    const { w, task } = await world();
    const said = [
      'Failed: codex runs cannot be fenced read-only and the definition "secretdef" is read-only: run it as claude',
      'Failed: agent definition "olddef" no longer exists. Restore it, or point the trigger at another with cast trigger update',
    ];
    for (const [i, summary] of said.entries()) {
      // the trigger now names another definition, so the name in its older failure is known to no row
      const id = await task({ agent_definition: "secretdef", agent_type: "codex", last_run_failed: true, last_run_summary: summary, short_id: `tr-${i + 1}` });
      await w.t.run((ctx: any) => ctx.db.patch(id, { agent_definition: "other" }));
      const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
      expect(mate.last_run_summary).toContain("agent definition this trigger names was not available");
      expect(mate.last_run_summary).not.toMatch(/secretdef|olddef/);
      expect(((await w.as.query(api.agentTasks.webGet, { id })) as any).last_run_summary).toBe(summary);
    }
  });
});

describe("the session a trigger arms from, which a team may read", () => {
  test("is told a definition or a pin was not available, never which", () => {
    const gone = failureForArmingSession({ cc_account: undefined, claude_profile: undefined }, 'agent definition "secretdef" no longer exists. Restore it');
    expect(gone).toBe("the agent definition this trigger names was not available");
    expect(failureForArmingSession({ cc_account: "work" }, "no such account \"work\" here")).toBe("the account or profile this trigger is pinned to was not available");
    expect(failureForArmingSession({}, "tmux is not installed")).toBe("tmux is not installed");
    expect(failureForArmingSession({}, undefined)).toBeUndefined();
  });
});

describe("the web's words", () => {
  test("a pin on a trigger that runs inside a session is refused without naming command flags", async () => {
    const { w, task } = await world();
    const id = await task({ originating_conversation_id: w.ids.convs[0], project_id: undefined, project_spawn: undefined });
    const said = await answer(w.as.mutation(api.agentTasks.webUpdate, { task_id: id, cc_account: "work" }));
    expect(said).toContain("runs inside a session");
    expect(said).not.toContain("--");
  });

  test("an empty agent hands a trigger back to its definition, and keeps claude for one with none", async () => {
    const { w, def, task } = await world();
    await def(`user:${w.ids.user}`, "d", { mode: "apply" });
    const named = await task({ agent_type: "codex", agent_definition: "d", short_id: "tr-1" });
    const bare = await task({ agent_type: "codex", short_id: "tr-2" });
    for (const id of [named, bare]) await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "" });
    expect((await w.row(named)).agent_type).toBeUndefined();
    expect((await w.row(bare)).agent_type).toBe("claude");
  });

  test("an empty agent sent with a definition decides on the definition the row will have, not the one it had", async () => {
    const { w, def, task } = await world();
    await def(`user:${w.ids.user}`, "d", { mode: "apply" });
    const plain = await task({ agent_type: "codex", short_id: "tr-1" });
    const named = await task({ agent_type: "codex", agent_definition: "d", short_id: "tr-2" });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: plain, agent_type: "", agent_definition: "d" });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: named, agent_type: "", agent_definition: "" });
    expect(await w.row(plain)).toMatchObject({ agent_definition: "d" });
    expect((await w.row(plain)).agent_type).toBeUndefined();
    expect((await w.row(named)).agent_type).toBe("claude");
  });

  test("a switch to codex and its undo put the account back with an agent that is absent again", async () => {
    const { w, def, task } = await world();
    await def(`user:${w.ids.user}`, "d", { mode: "apply" });
    const id = await task({ agent_type: undefined, agent_definition: "d", cc_account: "work" });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "codex", cc_account: "" });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "", cc_account: "work" }); // what the undo sends
    expect(await w.row(id)).toMatchObject({ cc_account: "work" });
    expect((await w.row(id)).agent_type).toBeUndefined();
  });

  test("an undo of a once trigger's time: a paused one takes it back, a scheduled one whose time passed is paused", async () => {
    const { w, task } = await world();
    const past = Date.now() - 3_600_000;
    const paused = await task({ status: "paused", schedule_type: "once", interval_ms: undefined, run_at: past });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: paused, schedule_type: "once", run_at: Date.now() + 5 * DAY });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: paused, schedule_type: "once", run_at: past, restore: true });
    expect(await w.row(paused)).toMatchObject({ run_at: past, status: "paused" });
    const live = await task({ schedule_type: "once", interval_ms: undefined, run_at: past, short_id: "tr-2" });
    const later = Date.now() + 5 * DAY;
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: live, schedule_type: "once", run_at: later });
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: live, schedule_type: "once", run_at: past, restore: true });
    // its time is not ahead: back on its old time and paused, never started by the undo
    expect(await w.row(live)).toMatchObject({ run_at: past, status: "paused" });
  });
});

test("a list of rows that name no definition reads nothing of the viewer's memberships", async () => {
  let reads = 0;
  const ctx = { db: { query: () => { reads++; throw new Error("no read expected"); }, get: () => { reads++; throw new Error("no read expected"); } } };
  const found = await readableDefinitions(ctx, "users_viewer" as any, [{ user_id: "users_a" }, { user_id: "users_b", agent_definition: null }, undefined, null]);
  expect(found.size).toBe(0);
  expect(reads).toBe(0);
});
