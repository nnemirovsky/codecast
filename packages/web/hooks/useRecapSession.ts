import { useCallback, useMemo, useRef } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { noteEvictedRows } from "../store/idbCollectionDiff";
import { getRecapAsk, recapVisitKey, setRecapAsk } from "../lib/recapAsk";
import { recapDue } from "../lib/recapSetting";
import type { StoppedHere } from "../lib/stoppedHere";
import { RECAP_DWELL_MS } from "./useRecap";
import { useRecapSettings } from "./useRecapSettings";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

type RecapAnswer = { status: "pending" | "ready" | "failed"; stale?: boolean; point: number; bullets: unknown[] } | null;
type RecapAsk = { ok: true; empty?: true } | { error: string } | null | undefined;

/** The "Since you looked" note, fed and asked for by the SESSION, not by the
 *  tile: the tile is a row in a virtualized transcript, and a row that scrolls
 *  out of view must not stop, restart or repeat anything. Mounted once with the
 *  session (useStoppedHereRule on the web, the session screen on the phone).
 *
 *  - Due (the person's settings say so for this visit): subscribe, folded or
 *    not, so unfolding paints at once. Not due: nothing.
 *  - The server answered that it holds no note, a failed one, or one that is out
 *    of date, and the tile is open: ask, once the session has been open for
 *    RECAP_DWELL_MS, wherever the reader is in the transcript. A folded tile
 *    asks for nothing, and unfolding it asks (at once when the wait has passed).
 *    Folding never unsubscribes and never takes back an ask on its way.
 *  - One ask for each visit (conversation and point), whatever the answer does
 *    next: a first ask that comes back failed does not send a second one. The
 *    server decides whether a failure from an earlier visit is old enough to try
 *    again; a note whose ask was refused, or empty, or whose read failed, reads
 *    as failed (lib/recapAsk). The ask state is outside any component, so a tile
 *    that remounts finds it.
 *  - A null answer drops the row the store cached (and its disk copy): a deleted
 *    or unshared session keeps no note.
 *  `active`: the session is on screen (a hidden tab or a blurred screen starts
 *  the wait over). It re-renders its host for the feed's own answers and for a
 *  setting changing, never for the ask or the tile. */
export function useRecapSession(conversationId: string | undefined, visit: StoppedHere | null | undefined, active: boolean): void {
  const { prefs, open } = useRecapSettings(conversationId);
  const due = !!visit && recapDue(prefs, visit);
  const point = visit?.until ?? 0;
  const key = conversationId && visit ? recapVisitKey(conversationId, point) : null;
  const feed = useMemo(() => ({ select: (answer: RecapAnswer) => (answer ? [{ ...answer, _id: conversationId, conversation_id: conversationId }] : null) }), [conversationId]);
  const args = due && conversationId && isConvexId(conversationId) ? { conversation_id: conversationId as any, point } : "skip";
  const { data, error } = useSyncCollection("sessionRecaps", (api as any).sessionRecaps.forVisit, args, feed);
  const request = useMutation((api as any).sessionRecapAsk.request);
  const answer = data as RecapAnswer | undefined;
  const mine = answer === undefined || answer === null || answer.point === point ? answer : undefined;
  const reason = mine === null ? "none" : mine?.stale ? "stale" : mine?.status === "failed" ? "failed" : null;

  // What the timer and the effects read, current as of the last render.
  const now = useRef({ key, conversationId, point, open, reason, request });
  now.current = { key, conversationId, point, open, reason, request };
  const dwelt = useRef<string | null>(null);

  const maybeAsk = useCallback(() => {
    const c = now.current;
    if (!c.key || !c.conversationId || dwelt.current !== c.key || !c.open || !c.reason || getRecapAsk(c.key).asked) return;
    const visitKey = c.key;
    setRecapAsk(visitKey, { asked: true });
    // The row is made by the server: a second ask for the same point is a no-op there, a failed row older than a few minutes is made again, and a note with enough new messages after it is written again.
    Promise.resolve(c.request({ conversation_id: c.conversationId as any, point: c.point }) as Promise<RecapAsk>)
      .then((result) => { if (result && ("error" in result || result.empty)) setRecapAsk(visitKey, { failed: true }); })
      .catch(() => setRecapAsk(visitKey, { failed: true }));
  }, []);

  // The wait: it starts when the session is open and the visit is due, and the tile need not be anywhere near the screen.
  const waiting = due && active && key !== null;
  useWatchEffect(() => {
    if (!waiting || !key || dwelt.current === key) return;
    const timer = setTimeout(() => { dwelt.current = key; maybeAsk(); }, RECAP_DWELL_MS);
    return () => clearTimeout(timer);
  }, [waiting, key, maybeAsk]);
  // Unfolded, or the server's answer changed: ask if the wait is over.
  useWatchEffect(() => { maybeAsk(); }, [key, open, reason, maybeAsk]);

  // A failed read (a backend without the function) reads as a failed note, and asks nothing.
  useWatchEffect(() => {
    if (key && error) setRecapAsk(key, { failed: true });
  }, [key, error]);

  // The server answered null: it holds no note for this person and visit (a deleted or unshared session, a row pruned). A cached row is not that note; drop it, from disk too.
  const gone = answer === null;
  useWatchEffect(() => {
    if (!gone || !conversationId) return;
    const st = useInboxStore.getState() as any;
    if (!st.sessionRecaps?.[conversationId]) return;
    if (st.syncRole === "host") noteEvictedRows("sessionRecaps", [conversationId]);
    st.dropRows("sessionRecaps", [conversationId]);
  }, [gone, conversationId]);
}
