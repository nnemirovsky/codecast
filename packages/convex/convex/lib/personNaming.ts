// How a person is named to another viewer, and whether their email goes with
// them: the one place the server asks. A leaf, so any function module can use it.
//
// THE RULE: an address is returned only to the person themselves, to a viewer a
// query has proved is on a team with them (`sharesTeam`), and to a team admin on
// that team's own page (`teamAdminPage`, which implies sharing the team). Anyone
// else, a signed-out or unresolved viewer included, is never given an address
// and is named without one. A person who hides theirs (users.hide_email) is
// further kept from teammates, so only themselves and a team admin on the team
// page read it. A person who has not hidden theirs reads to a teammate as
// before: a name, then their GitHub username, then the address, then "Teammate".
// The part before the @ is never built.
//
// Every query that returns or stores a person's name or address goes through this
// file (`emailLeaks.guard.test.ts` fails on one that does not). Matching on an
// email (invites, work-domain join, Slack, decision audiences) stays on the
// server and reads the row directly; this is for what a query RETURNS or STORES.
// A label written onto a row (a notification title, a comment's author) is named
// for no viewer (`personNameFor(user, null)`): it is read later by people nobody
// has proved yet, so it never holds an address.

type PersonRow = {
  _id?: unknown;
  name?: string | null;
  email?: string | null;
  github_username?: string | null;
  hide_email?: boolean | null;
} | null | undefined;

/** Who is reading. `userId` is the signed-in person (unresolved matches nobody).
 *  `sharesTeam` is set only by a query that has proved the reader is a member of
 *  the team whose people it lists (see teamViewer). `teamAdminPage` is set only
 *  when it has proved the reader is an admin of that team and is serving that
 *  team's own page (see adminPageViewer). A viewer with neither, or none at all,
 *  is no one's teammate and is never given an address. */
export type EmailViewer = { userId?: unknown; sharesTeam?: boolean; teamAdminPage?: boolean } | null | undefined;

/** The neutral name for a person who has shown none and whose email is not for this viewer. */
export const NEUTRAL_TEAMMATE = "Teammate";

/** Whether this person keeps their email to themselves. */
export function emailHidden(person: PersonRow): boolean {
  return person?.hide_email === true;
}

function isSelf(person: PersonRow, viewer: EmailViewer): boolean {
  const id = person?._id;
  const me = viewer?.userId;
  return id != null && me != null && String(id) === String(me);
}

/** The person's email as this viewer may read it, or null: themselves, a team
 *  admin on the team page, or a teammate when they have not hidden it. Nobody
 *  else, a null viewer included. */
export function emailFor(person: PersonRow, viewer: EmailViewer): string | null {
  const email = person?.email?.trim();
  if (!email) return null;
  if (isSelf(person, viewer) || viewer?.teamAdminPage === true) return email;
  return viewer?.sharesTeam === true && !emailHidden(person) ? email : null;
}

/** How a person is named to this viewer: their display name, then their GitHub
 *  username, then their email when `emailFor` gives it to this viewer, else
 *  "Teammate". Never builds the part before the @, and never returns an address
 *  to a viewer who is not on a team with the person. */
export function personNameFor(person: PersonRow, viewer: EmailViewer): string {
  return person?.name?.trim() || person?.github_username || emailFor(person, viewer) || NEUTRAL_TEAMMATE;
}

async function membershipOf(ctx: { db: any }, userId: { toString(): string }, teamId: unknown) {
  return ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .first();
}

/** The viewer for a query that lists a team's people: `sharesTeam` only when the
 *  reader is a member of that team. Reads one membership. */
export async function teamViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  return { userId, sharesTeam: !!(await membershipOf(ctx, userId, teamId)) };
}

/** The viewer for a team's own page: `sharesTeam` for a member, and
 *  `teamAdminPage` only when the reader is an admin of that team. Reads one
 *  membership. */
export async function adminPageViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  const membership = await membershipOf(ctx, userId, teamId);
  return { userId, sharesTeam: !!membership, teamAdminPage: membership?.role === "admin" };
}

export type Namer = {
  /** The person's name for this reader, an address included only as `emailFor` allows. */
  name(person: PersonRow): Promise<string>;
  /** The person's address for this reader, or null. */
  address(person: PersonRow): Promise<string | null>;
  /** The viewer to hand to `emailFor` / `personNameFor` for this person. */
  viewer(person: PersonRow): Promise<EmailViewer>;
};

async function teamIdsOf(ctx: { db: any }, userId: unknown): Promise<Set<string>> {
  const rows = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return new Set(rows.map((m: any) => String(m.team_id)));
}

/** A reader for a query that names people it has not tied to one team: each
 *  person is proved on a team with the reader (the reader's teams are read once,
 *  each person's once, and the answers are kept for the call). A reader with no
 *  id shares a team with nobody. A person who shows a name or a GitHub username
 *  needs no proof to be named, so that case reads nothing. */
export function personNamer(ctx: { db: any }, userId: unknown): Namer {
  let mine: Promise<Set<string>> | undefined;
  const shared = new Map<string, Promise<boolean>>();
  const sharesWith = (person: PersonRow): Promise<boolean> => {
    const id = person?._id;
    if (userId == null || id == null) return Promise.resolve(false);
    const key = String(id);
    let known = shared.get(key);
    if (!known) {
      known = (async () => {
        mine ??= teamIdsOf(ctx, userId);
        const [a, b] = await Promise.all([mine, teamIdsOf(ctx, id)]);
        for (const t of b) if (a.has(t)) return true;
        return false;
      })();
      shared.set(key, known);
    }
    return known;
  };
  const viewer = async (person: PersonRow): Promise<EmailViewer> => ({ userId, sharesTeam: await sharesWith(person) });
  return {
    viewer,
    async address(person) {
      if (!person?.email?.trim()) return null;
      return emailFor(person, isSelf(person, { userId }) ? { userId } : await viewer(person));
    },
    async name(person) {
      const shown = person?.name?.trim() || person?.github_username;
      return shown || personNameFor(person, person?.email?.trim() ? await viewer(person) : null);
    },
  };
}

// The namer an inbox recompute names people with, kept in this file so the hot entries load one file for naming.
// `stampInboxViewerFields` is handed only the memoized `getDoc` of the call, so that function carries the ctx it
// reads through (`withCtx`), and the namer is kept per function and per viewer. A getDoc that carries no ctx names
// people as a viewer proved on no team would be named: never by address.
export type MemoGet = ((id: any) => Promise<any>) & { ctx?: { db: any } };

/** Tag a memoized get with the ctx it reads through. */
export function withCtx<F extends (id: any) => Promise<any>>(get: F, ctx: { db: any }): F & { ctx: { db: any } } {
  return Object.assign(get, { ctx });
}

const namers = new WeakMap<object, Map<string, Namer>>();

/** The namer for this call's reads and this viewer. */
export function inboxNamer(getDoc: MemoGet, viewerId: unknown): Namer {
  const byViewer = namers.get(getDoc) ?? new Map<string, Namer>();
  namers.set(getDoc, byViewer);
  const key = String(viewerId);
  let namer = byViewer.get(key);
  if (!namer) {
    namer = personNamer(getDoc.ctx ?? { db: { query: () => ({ withIndex: () => ({ collect: async () => [] }) }) } }, viewerId);
    byViewer.set(key, namer);
  }
  return namer;
}

/** The first of these people whose name, or whose address this reader may read, holds the text. An address the
 *  reader may not read never matches, so a search cannot find a hidden one. */
export async function findMemberByName<U extends { name?: string | null }>(namer: Namer, users: U[], needleLower: string): Promise<U | undefined> {
  for (const u of users) {
    if ((u.name?.toLowerCase() || "").includes(needleLower)) return u;
    if (((await namer.address(u as any))?.toLowerCase() || "").includes(needleLower)) return u;
  }
  return undefined;
}
