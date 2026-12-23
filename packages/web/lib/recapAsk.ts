// What the session knows about one visit's "Since you looked" ask: whether it
// was made, and whether it could not be (refused, nothing to write, the read
// failed). It lives here, outside any component, because the tile is a row in a
// virtualized transcript that unmounts as the reader scrolls and mounts again:
// what the visit has asked for and what came of it must not reset with the row.
// The note itself is the store's `sessionRecaps` row; this holds only the two
// client-side facts the server's row cannot say.
//
// Keyed by conversation and point (one ask for each visit). A few visits are
// kept. Relative imports only: the phone uses this too.

import { useSyncExternalStore } from "react";

export type RecapAskState = {
  /** The ask went out (or was decided against for good): never again for this visit. */
  asked: boolean;
  /** The ask was refused or came back with nothing to write, or the read failed: the note reads as failed. */
  failed: boolean;
};

const IDLE: RecapAskState = { asked: false, failed: false };
const KEEP = 40;
const states = new Map<string, RecapAskState>();
const listeners = new Set<() => void>();

export const recapVisitKey = (conversationId: string, point: number): string => `${conversationId}:${point}`;

export const getRecapAsk = (key: string | null | undefined): RecapAskState => (key ? states.get(key) ?? IDLE : IDLE);

export function setRecapAsk(key: string, patch: Partial<RecapAskState>): void {
  const before = states.get(key) ?? IDLE;
  const next = { ...before, ...patch };
  if (next.asked === before.asked && next.failed === before.failed) return;
  // Re-set moves the key to the end: the oldest visits are the ones that go.
  states.delete(key);
  states.set(key, next);
  while (states.size > KEEP) states.delete(states.keys().next().value as string);
  for (const fn of [...listeners]) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

/** The visit's ask state, live. */
export function useRecapAsk(key: string | null | undefined): RecapAskState {
  return useSyncExternalStore(subscribe, () => getRecapAsk(key), () => IDLE);
}

/** Tests only: forget every visit. */
export function resetRecapAsks(): void {
  states.clear();
  for (const fn of [...listeners]) fn();
}
