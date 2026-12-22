// The namer an inbox recompute names people with. `stampInboxViewerFields`
// is handed only the memoized `getDoc` of the call, so that function carries
// the ctx it reads through (`withCtx`), and the namer is kept per function and
// per viewer: the viewer's teams and each author's are read once for the call.
// A getDoc that carries no ctx names people as no viewer proved on a team
// would be named: never by address.
import { personNamer, type Namer } from "./personNaming";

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
