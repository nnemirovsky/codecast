// A refusal names an agent definition only to someone who may read it: a role trigger whose seat another account runs
// is changed by that account, and the owner's private definition stays the owner's.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

async function world() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const samvit = await ctx.db.insert("users", { name: "Samvit" });
    const ashot = await ctx.db.insert("users", { name: "Ashot" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    for (const [u, tok] of [[samvit, "samvit-token"], [ashot, "ashot-token"], [mate, "mate-token"]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(tok), name: "t", created_at: 1, last_used_at: 1 });
    }
    const team = await ctx.db.insert("teams", { name: "Union", features: { org: true }, invite_code: "union-gate", created_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: samvit, role: "admin", joined_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: ashot, role: "admin", joined_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: mate, role: "member", joined_at: now });
    const convOf = (user: any, sid: string) => ctx.db.insert("conversations", {
      user_id: user, team_id: team, agent_type: "claude_code", session_id: sid, started_at: now, updated_at: now,
      message_count: 1, is_private: false, status: "active",
    } as any);
    const samvitConv = await convOf(samvit, "s-samvit");
    const mateConv = await convOf(mate, "s-mate");
    const task = await ctx.db.insert("agent_tasks", {
      user_id: samvit, short_id: "tr-1", title: "Daily sweep", prompt: "Sweep", originating_conversation_id: samvitConv,
      schedule_type: "recurring", interval_ms: 86_400_000, mode: "apply", status: "scheduled", run_at: now + 60_000,
      retry_count: 0, max_retries: 3, run_count: 0, created_at: 1,
    } as any);
    return { samvit, ashot, mate, team, samvitConv, mateConv, task };
  });
  return { t, ...ids };
}

const asUser = (t: any, id: any) => t.withIdentity({ subject: `${id}|session` });
const read = (w: any) => w.t.run((ctx: any) => ctx.db.get(w.task));


setDefaultTimeout(60_000);

test("the account that runs a role trigger's seat is refused without the owner's private definition's name", async () => {
  const w = await world();
  const role = await asUser(w.t, w.ashot).mutation(anyApi.orgRoles.create, { name: "Agent Quality", handle: "agent-quality", team_id: w.team, provision: false });
  await w.t.mutation(anyApi.agentDefinitions.upsert, { api_token: "samvit-token", name: "secret-audit", description: "d", mode: "propose" });
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.samvitConv, { user_id: w.ashot });
    const bot = await ctx.db.insert("users", { name: "Agent Quality", is_bot: true });
    const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: w.team, bot_user_id: bot, host_user_id: w.ashot, conversation_id: w.samvitConv, name: "Agent Quality", status: "active", org_role_id: role._id, created_at: Date.now() });
    await ctx.db.patch(role._id, { anchor_id: anchor });
    await ctx.db.patch(w.task, { role_id: role._id, agent_definition: "secret-audit", agent_type: "claude" });
  });
  const seat = await asUser(w.t, w.ashot).mutation(anyApi.agentTasks.webUpdate, { task_id: w.task, agent_type: "codex" }).then(() => "no refusal", (x: any) => String(x.message));
  expect(seat).toContain("read-only");
  expect(seat).not.toContain("secret-audit");
});

test("the owner who is refused for a change to their own trigger is told the definition's name", async () => {
  const w = await world();
  await w.t.mutation(anyApi.agentDefinitions.upsert, { api_token: "samvit-token", name: "secret-audit", description: "d", mode: "propose" });
  await w.t.run((ctx: any) => ctx.db.patch(w.task, { agent_definition: "secret-audit", agent_type: "claude" }));
  const own = await asUser(w.t, w.samvit).mutation(anyApi.agentTasks.webUpdate, { task_id: w.task, agent_type: "codex" }).then(() => "no refusal", (x: any) => String(x.message));
  expect(own).toContain("secret-audit");
});
