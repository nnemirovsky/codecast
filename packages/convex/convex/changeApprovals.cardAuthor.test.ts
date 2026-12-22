// Who an approval card is asked, when the pull request has no run behind it: the author is asked nothing, found by
// the row's stored GitHub id (lib/prAuthorRule) and not by a login that may have been renamed. The same rule decides
// whether an answer counts (changeApprovals.prAuthor.test.ts), so a card never stays with someone it would refuse.
import { describe, expect, test } from "bun:test";
import { settle } from "./changeApprovals";
import { cardPeople } from "./lib/changeApprovalCards";
import { approvalCardRefusal } from "./lib/changeApprovalRows";
import { HEAD, installation, prRow, REPO } from "./changeApprovals.testkit";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";

type Account = { _id: string; name: string; github_username?: string; github_id?: string };
const ANA: Account = { _id: "u_ana", name: "Ana", github_username: "ana", github_id: "100" }; // signed in before the rename
const BO: Account = { _id: "u_bo", name: "Bo", github_username: "bo", github_id: "300" };

/** Ana is the area's owner and opened the pull request, renamed since: its row has her id and her new login. */
function world(users: Account[], row: { login: string; id?: string }, admins: string[] = ["u_bo"]) {
  const queried: string[] = [];
  const db: any = makeFakeDb(structuredClone({
    github_app_installations: [installation],
    pull_requests: [{ ...prRow, author_github_username: row.login, ...(row.id ? { author_github_id: row.id } : {}) }],
    users,
    team_memberships: users.map((u, i) => ({ _id: `m${i}`, team_id: "team1", user_id: u._id, role: admins.includes(u._id) ? "admin" : "member", joined_at: i })),
    conversations: users.map((u) => ({ _id: `c_${u._id}`, session_id: `own-${u._id}`, user_id: u._id, title: "Own", updated_at: 1, team_id: "team1" })),
    anchors: [], session_decisions: [], decision_inbox: [], task_comments: [], pending_messages: [], workflow_runs: [], change_approvals: [],
  }), { indexes: schemaIndexes(schema as any) });
  const query = db.query.bind(db);
  db.query = (table: string) => {
    const q = query(table);
    const withIndex = q.withIndex.bind(q);
    q.withIndex = (name: string, fn?: any) => { queried.push(`${table}.${name}`); return withIndex(name, fn); };
    return q;
  };
  return { db, ctx: { db, scheduler: { runAfter: async () => {} } }, queried };
}

const LIVE = "ana-now"; // the login GitHub gives the author now
const ask = (w: ReturnType<typeof world>, over: Record<string, any> = {}) => (settle as any)._handler(w.ctx, {
  repository: REPO, pr_number: 7, head_sha: HEAD, judged: ["outreach/line/change/land.cast"], key: "k1",
  automatic: { head_sha: HEAD, failed: true, reason: "no budget", at: 1 },
  people: { title: "Edit land", author_login: LIVE, area_owner: { user_id: "u_ana", name: "Ana" }, engineers: [], ...over },
});
const asked = (w: ReturnType<typeof world>): string[] => w.db._tables.session_decisions.find((d: any) => d.approval_card)?.asked_user_ids ?? [];
/** What the card's person gets when they approve it. */
async function approve(w: ReturnType<typeof world>, userId: string) {
  const card = w.db._tables.session_decisions.find((d: any) => d.approval_card);
  return approvalCardRefusal(w.ctx, card, { kind: "user", user_id: userId as any }, { status: "answered", answer_index: 0 });
}

describe("the card of a renamed author", () => {
  test("an area owner who opened the pull request and renamed on GitHub is not asked, and the one asked can answer", async () => {
    const w = world([ANA, BO], { login: LIVE, id: "100" });
    await ask(w);
    expect(asked(w)).toEqual(["u_bo"]);
    expect(await approve(w, "u_bo")).toBeNull();
  });

  test("a row's id finds the author whatever login the account carries, and by index, never a scan", async () => {
    const w = world([ANA, BO], { login: LIVE, id: "100" });
    await ask(w);
    expect(w.queried).toContain("users.by_github_id");
    expect(w.queried.filter((q) => q.startsWith("users.")).every((q) => ["users.by_github_id", "users.by_github_username"].includes(q))).toBe(true);
  });

  test("two accounts with one id are both the author: neither is asked", async () => {
    const second: Account = { _id: "u_ana_2", name: "Ana", github_username: "ana-placeholder", github_id: "100" };
    const w = world([second, ANA, BO], { login: LIVE, id: "100" }, ["u_ana_2", "u_bo"]);
    await ask(w);
    expect(asked(w)).toEqual(["u_bo"]);
  });

  test("a stranger who took the old login is not the author: its owner is asked", async () => {
    const w = world([ANA, BO], { login: "ana", id: "200" });
    await ask(w, { author_login: "ana" });
    expect(asked(w)).toEqual(["u_ana"]);
  });

  test("a row without an id goes by the login", async () => {
    const w = world([ANA, BO], { login: "ana" });
    await ask(w, { author_login: "ana" });
    expect(asked(w)).toEqual(["u_bo"]);
  });
});

describe("with a run behind the pull request", () => {
  test("the author is who the question goes to when no one owns the area, found by the row's id", async () => {
    const w = world([ANA, BO], { login: LIVE, id: "100" });
    const to = (id?: string) => cardPeople(w.ctx, { teamId: "team1" as any, run: {}, camAsked: false, author_login: LIVE, ...(id ? { author_github_id: id } : {}), engineers: [], engineerYes: null });
    expect((await to("100")).unreadable.user_id).toBe("u_ana");
    // Without the id the renamed account is not found, and the admin is asked.
    expect((await to()).unreadable.user_id).toBe("u_bo");
  });
});

describe("an account with a GitHub login and no stored id, on a pull request whose row has an id", () => {
  const OLD: Account = { _id: "u_old", name: "Old", github_username: "old-login" };

  test("is not asked while someone else can be", async () => {
    const w = world([OLD, BO], { login: LIVE, id: "100" });
    await ask(w, { area_owner: { user_id: "u_old", name: "Old" } });
    expect(asked(w)).toEqual(["u_bo"]);
    expect(await approve(w, "u_bo")).toBeNull();
  });

  test("an account with no GitHub login at all is asked as before", async () => {
    const plain: Account = { _id: "u_plain", name: "Plain" };
    const w = world([plain, BO], { login: LIVE, id: "100" });
    await ask(w, { area_owner: { user_id: "u_plain", name: "Plain" } });
    expect(asked(w)).toEqual(["u_plain"]);
    expect(await approve(w, "u_plain")).toBeNull();
  });
});
