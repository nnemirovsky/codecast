// The rule that a pull request's author never approves their own change compares the person answering with the
// author. The row's stored GitHub id decides who the author is: a login can be renamed or taken over, and several
// codecast accounts can carry one id or one login. Ana (id 100) renamed her account to "ana-now", and a stranger
// (id 200) took "ana".
import { describe, expect, test } from "bun:test";
import { approvalCardRefusal, settleCardApproval } from "./lib/changeApprovalRows";
import { UNLINKED_REFUSAL } from "./lib/prAuthorRule";
import { countedWithoutRun } from "./lib/automaticReviewHold";
import { makeFakeDb } from "./testDb";

const REPO = "union-ai/union-mobile";
const REFUSED = "You opened this pull request, so your approval of it does not count";

type Row = { login: string; id?: string };
type Account = { _id: string; github_username?: string; github_id?: string; name?: string };
const ANA: Account = { _id: "u_ana", name: "Ana", github_username: "ana", github_id: "100" }; // signed in before the rename
const BO: Account = { _id: "u_bo", name: "Bo", github_username: "bo", github_id: "300" };

function world(row: Row | null, users: Account[]) {
  return makeFakeDb({
    users,
    pull_requests: row ? [{
      _id: "pr1", team_id: "team1", repository: REPO, number: 7, state: "open", title: "t", body: "", github_pr_id: 99,
      author_github_username: row.login, ...(row.id ? { author_github_id: row.id } : {}), linked_session_ids: [], created_at: 1, updated_at: 1,
    }] : [],
  });
}

/** An approving answer to a hold's card, from `userId`, who the card asked. Null when it counts. */
async function approve(db: any, userId: string) {
  const asked = db._tables.users.map((u: any) => u._id);
  const card: any = {
    approval_card: true, status: "pending", options: [{ label: "Approve merge" }, { label: "Revise" }], asked_user_ids: asked,
    approval: { asked, repository: REPO, pr_number: 7, reason: "held" },
  };
  return approvalCardRefusal({ db }, card, { kind: "user", user_id: userId as any }, { status: "answered", answer_index: 0 });
}

describe("who the author is", () => {
  test("a renamed author cannot approve their own pull request", async () => {
    // The row has the login Ana has now, her user row the one she signed in with.
    expect(await approve(world({ login: "ana-now", id: "100" }, [ANA, BO]), "u_ana")).toStartWith(REFUSED);
  });

  test("the former owner of the login can approve the stranger's pull request", async () => {
    expect(await approve(world({ login: "ana", id: "200" }, [ANA, BO]), "u_ana")).toBeNull();
  });

  test("a user with the row's login and no stored id counts as the author", async () => {
    const old = { _id: "u_old", name: "Old", github_username: "ana" };
    expect(await approve(world({ login: "ana", id: "200" }, [old, BO]), "u_old")).toStartWith(REFUSED);
  });

  test("a user with a login that is not the row's and no stored id is refused: codecast cannot tell, and says what to do", async () => {
    // Ana renamed, a webhook updated the row's login, and her account never stored the id.
    const unlinked = { _id: "u_old", name: "Old", github_username: "ana" };
    expect(await approve(world({ login: "ana-now", id: "100" }, [unlinked, BO]), "u_old")).toBe(UNLINKED_REFUSAL);
    expect(UNLINKED_REFUSAL).toContain("Sign in with GitHub again");
  });

  test("a user with no GitHub login at all is not refused", async () => {
    const plain = { _id: "u_plain", name: "Plain" };
    expect(await approve(world({ login: "ana-now", id: "100" }, [plain, BO]), "u_plain")).toBeNull();
  });

  test("a row without an id goes by the login, as before", async () => {
    const db = world({ login: "ana" }, [ANA, BO]);
    expect(await approve(db, "u_ana")).toStartWith(REFUSED);
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("a login compares without regard to case", async () => {
    expect(await approve(world({ login: "Ana" }, [ANA, BO]), "u_ana")).toStartWith(REFUSED);
  });

  test("two accounts with one GitHub id are both the author", async () => {
    // The placeholder an org sync made and the account the person signed in with later.
    const second = { _id: "u_ana_2", name: "Ana", github_username: "ana-placeholder", github_id: "100" };
    const db = world({ login: "ana-now", id: "100" }, [second, ANA, BO]);
    expect(await approve(db, "u_ana")).toStartWith(REFUSED);
    expect(await approve(db, "u_ana_2")).toStartWith(REFUSED);
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("two accounts with one login and no id are both the author", async () => {
    const a = { _id: "u_a", name: "A", github_username: "ana" };
    const b = { _id: "u_b", name: "B", github_username: "ana" };
    const db = world({ login: "ana" }, [a, b, BO]);
    expect(await approve(db, "u_a")).toStartWith(REFUSED);
    expect(await approve(db, "u_b")).toStartWith(REFUSED);
  });

  test("an author no codecast account matches bars no one", async () => {
    const db = world({ login: "dependabot[bot]", id: "49699333" }, [ANA, BO]);
    expect(await approve(db, "u_ana")).toBeNull();
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("a pull request codecast does not hold bars no one", async () => {
    expect(await approve(world(null, [ANA, BO]), "u_ana")).toBeNull();
  });
});

describe("the approvals that count with no run behind the pull request", () => {
  const counted = async (db: any) => {
    const decisions = [{ _id: "d1", approval_card: true, approval: { asked: ["u_ana", "u_bo"] } }];
    db._tables.session_decisions = decisions;
    const rows: any[] = [{ _id: "a1", user_id: "u_ana", decision_id: "d1" }, { _id: "a2", user_id: "u_bo", decision_id: "d1" }];
    return (await countedWithoutRun({ db }, REPO, 7, rows)).map((r: any) => r._id);
  };

  test("a renamed author's own approval does not count", async () => {
    expect(await counted(world({ login: "ana-now", id: "100" }, [ANA, BO]))).toEqual(["a2"]);
  });

  test("the former owner of the login's approval counts on the stranger's pull request", async () => {
    expect(await counted(world({ login: "ana", id: "200" }, [ANA, BO]))).toEqual(["a1", "a2"]);
  });

  test("an approval from an account with a login and no stored id does not count", async () => {
    const unlinked = { _id: "u_ana", name: "Old", github_username: "ana-old" };
    expect(await counted(world({ login: "ana-now", id: "100" }, [unlinked, BO]))).toEqual(["a2"]);
  });
});

// A card's answer is recorded (settleApprovalCard) and may release the hold the pull request is under (mayClearHold).
describe("the answers a card records", () => {
  const card = (userId: string, over: Record<string, any> = {}) => ({
    _id: "d1", approval_card: true, options: [{ label: "Approve merge" }, { label: "Revise" }], conversation_id: "c1", asked_user_ids: [userId],
    approval: { repository: REPO, pr_number: 7, judged_key: "k1", files: [], reason: "held", held: true, asked: [userId], ...over },
  });
  const settle = async (db: any, userId: string, over?: Record<string, any>) => {
    await settleCardApproval({ db, scheduler: { runAfter: async () => {} } }, card(userId, over) as any, { status: "answered", answer_index: 0 }, { kind: "user", user_id: userId as any }, 10);
    return db._tables.change_approvals.map((a: any) => a.user_id);
  };
  const held = (row: Row) => {
    const db = world(row, [ANA, BO]);
    db._tables.change_approvals = [];
    db._tables.pull_requests[0].approval = { head_sha: "h", state: "pending", description: "d", held: true };
    return db;
  };

  test("the author's approval of a held pull request is not recorded, a stranger's is", async () => {
    expect(await settle(held({ login: "ana-now", id: "100" }), "u_ana")).toEqual([]);
    expect(await settle(held({ login: "ana-now", id: "100" }), "u_bo")).toEqual(["u_bo"]);
  });

  test("an account that cannot be told from the author records nothing", async () => {
    const db = held({ login: "ana-now", id: "100" });
    db._tables.users.push({ _id: "u_old", name: "Old", github_username: "ana-old" });
    expect(await settle(db, "u_old")).toEqual([]);
  });

  test("a person who is not the author releases the hold, the author's own answer never does", async () => {
    // A run's card posted while the pull request was held: it records the author's answer, but the hold stays.
    const run = { run_id: "run1", reason: "mechanism" };
    const byAuthor = held({ login: "ana-now", id: "100" });
    expect(await settle(byAuthor, "u_ana", run)).toEqual(["u_ana"]);
    expect(byAuthor._tables.pull_requests[0].approval.held).toBe(true);
    const byBo = held({ login: "ana-now", id: "100" });
    expect(await settle(byBo, "u_bo", run)).toEqual(["u_bo"]);
    expect(byBo._tables.pull_requests[0].approval.held).toBeUndefined();
  });
});
