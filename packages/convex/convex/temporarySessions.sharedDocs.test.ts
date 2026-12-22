// A doc shared with the session's person by name (docs.readers) outside their teams. Only a private huddle's board has
// readers (callStage.grantRoomBoard), and an entry the person wrote on it from the session names the session, so the
// delete's last check reads the boards written since the session began and keeps the session they name.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { grantRoomBoard } from "./callStage";
import { dmRoomKey } from "./callRooms";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { HOUR, convOf, row, rowOf, setup, sweep, temporary, due, type World } from "./temporarySessions.testkit";

const bare = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));
const mark = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const token = async (w: World) => {
  const t = "8".repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(t), name: "cli", created_at: 1, last_used_at: 1 }));
  return t;
};
const check = (w: World, conv: any, budget = { left: 1000 }, scan?: any) =>
  w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], budget, scan));
const entry = (session: string) => [{ type: "note", timestamp: 1, content: "x", session_id: session }];

/** The board owner: in a team of their own, which the session's person is not in, with a private huddle open between the two of them. */
async function huddle(w: World) {
  const { host, room } = await w.t.run(async (ctx: any) => {
    const host = await ctx.db.insert("users", { name: "Host", email: "host@x.dev" });
    const team = await ctx.db.insert("teams", { name: "Elsewhere", invite_code: "ELSE", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "admin", joined_at: 1 });
    const room = dmRoomKey(String(host), String(w.me));
    const now = Date.now();
    await ctx.db.insert("call_room_state", { room_key: room, team_id: team, locked: true, locked_by: host, private: true });
    await ctx.db.insert("call_members", { room_key: room, team_id: team, user_id: host, user_name: "Host", joined_at: now, last_seen: now, muted: false, camera: false, sharing: false });
    await ctx.db.insert("transcripts", { room_key: room, team_id: team, started_by: host, status: "live", started_at: now, routes: [], last_seq: 0 });
    return { host, room };
  });
  const { doc_id } = await w.as(host).mutation(api.callStage.openCallBoard, { room_key: room });
  return { host, room, board: doc_id };
}
/** A board of someone else's workspace, listing `readers`, as grantRoomBoard leaves one. */
const board = (w: World, host: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => row(ctx, "docs", { user_id: host, workspace: `user:${host}`, title: "Board", doc_type: "board", updated_at: 1, created_at: 1, readers: [w.me], ...extra }));
const host = (w: World) => w.t.run((ctx: any) => ctx.db.insert("users", { name: "Host2", email: "host2@x.dev" }));

describe("a doc shared by name, outside the person's teams", () => {
  test("the huddle's board is the person's by name, and an entry from the session before the mark refuses it, with a full id", async () => {
    const w = await setup();
    const t = await token(w);
    const h = await huddle(w);
    const stored = await w.t.run((ctx: any) => ctx.db.get(h.board));
    expect(stored).toMatchObject({ doc_type: "board", workspace: `user:${h.host}`, readers: [w.me] });
    const conv = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "sess-b1", started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true }));
    await Bun.sleep(5);
    await w.t.mutation(api.docs.addComment, { api_token: t, id: h.board, content: "a note", session_id: "sess-b1" } as any);
    expect((await w.t.run((ctx: any) => ctx.db.get(h.board))).entries[0].session_id).toBe("sess-b1");
    expect((await check(w, conv)).trace).toBe("doc");
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(doc\)/);
  });

  test("and with the session's short id", async () => {
    const w = await setup();
    const t = await token(w);
    const h = await huddle(w);
    const conv = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "sess-b2", short_id: "abc1234", started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true }));
    await Bun.sleep(5);
    await w.t.mutation(api.docs.addComment, { api_token: t, id: h.board, content: "a note", session_id: "abc1234" } as any);
    expect((await w.t.run((ctx: any) => ctx.db.get(h.board))).entries[0].session_id).toBe("abc1234");
    expect((await check(w, conv)).trace).toBe("doc");
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(doc\)/);
  });

  test("a session already marked, whose hook was missed, is kept by the delete's check", async () => {
    const w = await setup();
    const h = await huddle(w);
    const conv = await temporary(w, 3 * HOUR, { session_id: "sess-b3" });
    await sweep(w.t);
    await w.t.run((ctx: any) => ctx.db.patch(h.board, { entries: entry("sess-b3"), updated_at: Date.now() + 10 }));
    await due(w.t);
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
    expect(await convOf(w.t, conv)).not.toBeNull();
  });
});

describe("which boards the check reads", () => {
  test("a board the person is not a reader of does not count", async () => {
    const w = await setup();
    const conv = await bare(w, { session_id: "sess-r1" });
    const h = await host(w);
    const other = await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Other", email: "other@x.dev" }));
    await board(w, h, { readers: [other], entries: entry("sess-r1"), updated_at: Date.now() + 10 });
    await board(w, h, { readers: undefined, entries: entry("sess-r1"), updated_at: Date.now() + 10 });
    expect((await check(w, conv)).trace).toBeNull();
    await board(w, h, { entries: entry("sess-r1"), updated_at: Date.now() + 10 });
    expect((await check(w, conv)).trace).toBe("doc");
  });

  test("a board that is not a board is not read", async () => {
    const w = await setup();
    const conv = await bare(w, { session_id: "sess-r2" });
    await board(w, await host(w), { doc_type: "note", entries: entry("sess-r2"), updated_at: Date.now() + 10 });
    expect((await check(w, conv)).trace).toBeNull();
  });

  test("a board not touched since the session began costs nothing to read", async () => {
    const w = await setup();
    const h = await host(w);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 40; i++) await row(ctx, "docs", { user_id: h, workspace: `user:${h}`, title: `Old ${i}`, doc_type: "board", updated_at: 1, created_at: 1, readers: [w.me], entries: entry("sess-r3") }); });
    await Bun.sleep(5);
    const conv = await bare(w, { session_id: "sess-r3" });
    await board(w, h, { updated_at: Date.now() + 10 });
    const budget = { left: 3000 };
    const result = await check(w, conv, budget);
    expect(result.trace).toBeNull();
    // Under the 40 old boards alone (each one is charged at the heavy weight), so a read that lost its lower bound fails here.
    expect(3000 - budget.left).toBeLessThan(40);
  });

  test("the check resumes across passes inside the boards", async () => {
    const w = await setup();
    const h = await host(w);
    const conv = await bare(w, { session_id: "sess-r4" });
    const at = Date.now() + 10;
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 20; i++) await row(ctx, "docs", { user_id: h, workspace: `user:${h}`, title: `B${i}`, doc_type: "board", updated_at: at + i, created_at: 1, readers: [w.me] });
      await row(ctx, "docs", { user_id: h, workspace: `user:${h}`, title: "Last", doc_type: "board", updated_at: at + 20, created_at: 1, readers: [w.me], entries: entry("sess-r4") });
    });
    let scan: any;
    let passes = 0;
    let inBoards = 0;
    for (; passes < 60; passes++) {
      const result = await check(w, conv, { left: 30 }, scan);
      if (result.trace) {
        expect(result.trace).toBe("doc");
        break;
      }
      expect(result.more).toBe(true);
      scan = result.scan;
      if (scan.step === "shared_boards" && scan.after !== null) inBoards++;
    }
    expect(passes).toBeLessThan(60);
    expect(inBoards).toBeGreaterThan(1);
  });
});

describe("what keeps readers on boards", () => {
  test("the board grant writes nothing on a doc that is not a board", async () => {
    const w = await setup();
    const h = await huddle(w);
    const note = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: h.host, workspace: `user:${h.host}`, title: "Note", doc_type: "note", updated_at: 1, created_at: 1 }));
    await w.t.run((ctx: any) => ctx.db.patch(h.board, { readers: [] }));
    const transcript = await w.t.run(async (ctx: any) => (await ctx.db.query("transcripts").first())._id);
    await w.t.run((ctx: any) => ctx.db.patch(transcript, { board_doc_id: note }));
    await w.t.run((ctx: any) => grantRoomBoard(ctx, h.room, [w.me]));
    expect((await w.t.run((ctx: any) => ctx.db.get(note))).readers).toBeUndefined();
  });

  test("a board cannot be promoted to a plan, and a note still can", async () => {
    const w = await setup();
    const h = await huddle(w);
    await expect(w.as(h.host).mutation(api.docs.webPromoteToPlan, { doc_id: h.board })).rejects.toThrow(/A board cannot become a plan/);
    expect((await w.t.run((ctx: any) => ctx.db.get(h.board))).doc_type).toBe("board");
    const note = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: h.host, workspace: `user:${h.host}`, title: "Note", doc_type: "note", updated_at: 1, created_at: 1, team_id: undefined }));
    const promoted = await w.as(h.host).mutation(api.docs.webPromoteToPlan, { doc_id: note });
    expect(promoted.plan_id).toBeDefined();
    expect((await w.t.run((ctx: any) => ctx.db.get(note))).doc_type).toBe("plan");
  });
});
