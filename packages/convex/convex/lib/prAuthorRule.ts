// The rule that a pull request's author never approves their own change, for one codecast account: the one place
// changeApprovalRows (the answer) and changeApprovalCards (who is asked) both ask it, so they cannot disagree.
//
// The row's stored GitHub id decides when it has one: the account whose own id equals it is the author, whatever login
// it carries (after a rename), and an account with another id is not (the login now belongs to someone else). An
// account with a GitHub login and no stored id cannot be told apart by id, and its login cannot be trusted either (it
// may have been renamed, or changed hands): it is `unlinked`, barred like the author until it signs in with GitHub
// again, which stores the id. An account with no GitHub login at all is never barred. A row without an id, from before
// it was stored, goes by the login alone. Several accounts can carry one id or login: each is judged on its own.
export type PrAuthor = { login?: string | null; id?: string | number | null };
/** `author`: the pull request is theirs. `unlinked`: codecast cannot tell, so their approval does not count. */
export type AuthorBar = "author" | "unlinked";

const has = (v: unknown) => v !== undefined && v !== null && v !== "";

export function authorBarOf(author: PrAuthor, user: { github_id?: unknown; github_username?: unknown } | null | undefined): AuthorBar | null {
  if (!user) return null;
  const login = typeof user.github_username === "string" ? user.github_username.toLowerCase() : "";
  const sameLogin = !!login && has(author.login) && login === String(author.login).toLowerCase();
  if (!has(author.id)) return sameLogin ? "author" : null;
  if (has(user.github_id)) return String(user.github_id) === String(author.id) ? "author" : null;
  if (sameLogin) return "author";
  return login ? "unlinked" : null;
}

/** Why an unlinked account's answer is refused: what it can do about it. */
export const UNLINKED_REFUSAL = "Codecast cannot tell whether you opened this pull request, because your account has no GitHub id stored. Sign in with GitHub again, then answer.";
