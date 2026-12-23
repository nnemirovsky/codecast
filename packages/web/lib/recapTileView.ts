// What the "Since you looked" tile draws, as one pure decision both apps read
// (components/conversation/RecapTile on the web, the phone's session/RecapTile).
//
// The tile never moves the transcript under the reader. While the note is being
// written the tile is ONE line, the header, at its final height. A note that
// lands while that line is on the page does not open anything: the line says it
// is ready and a press opens it. A row that mounts with a note to show draws it
// open. The header is a button only when a press shows (or folds) something.
//
// Inputs: the note (NoteKind), how many items wait on the person, whether the
// person left the tile open (not folded), whether they pressed a ready late
// note open (`revealed`), and `atMount`, the note and the waiting count the row
// had when it mounted (null on that first render).
//
//   note        at mount     waiting  open  revealed | line  press    status   body
//   ----------  -----------  -------  ----  -------- | ----  -------  -------  ----------------
//   writing     -            0        any   -        | yes   none     writing  -
//   writing     -            >0       yes   -        | yes   fold     writing  waiting
//   writing     -            >0       no    -        | yes   unfold   writing  -
//   ready       ready        0        yes   -        | yes   fold     -        bullets
//   ready       ready        any      yes   -        | yes   fold     -        waiting, bullets
//   ready       ready        any      no    -        | yes   unfold   -        -
//   ready       not ready    any      any   no       | yes   reveal   ready    waiting if open
//   ready       not ready    any      any   yes      | yes   fold     -        waiting, bullets (open)
//   empty       -            0        any   -        | gone, unless the row drew a line at mount (then: yes, none, empty)
//   failed      -            0        any   -        | gone, unless the row drew a line at mount (then: yes, none, failed)
//   empty       -            >0       yes   -        | yes   fold     empty    waiting
//   failed      -            >0       yes   -        | yes   fold     failed   waiting
//   empty/failed -           >0       no    -        | yes   unfold   quiet    -
//
// "ready" is a note with bullets, including one being written again or whose
// rewrite failed (the old bullets are the best the person has). "writing" is no
// note yet (not asked, loading, pending). What waits on the person shows
// whatever happened to the note. A press on a held note ("reveal") also opens a
// tile that was folded.

import type { RecapView } from "../hooks/useRecap";

type Bullets = Pick<RecapView, "status" | "bullets">;

export type NoteKind = "writing" | "ready" | "empty" | "failed";
export type RecapPress = "fold" | "unfold" | "reveal";
export type RecapStatus = "writing" | "ready" | "empty" | "failed";

/** What the note is, for the tile. `recap`: null (not asked yet) and undefined (loading) both read as writing. */
export function noteKind(recap: Bullets | null | undefined): NoteKind {
  if (recap && recap.bullets.length > 0) return "ready";
  if (recap?.status === "ready") return "empty";
  if (recap?.status === "failed") return "failed";
  return "writing";
}

/** What the row had when it mounted: the first render of an instance takes it, and it keeps it. */
export type RecapAtMount = { note: NoteKind; waiting: number };

export type RecapTileInput = {
  recap: Bullets | null | undefined;
  waiting: number;
  open: boolean;
  revealed: boolean;
  /** null on the render that mounts the row. */
  atMount: RecapAtMount | null;
};

export type RecapTileView = {
  /** False: draw nothing. */
  visible: boolean;
  /** What a press on the header does; null: the header is not a button (no chevron, no aria-expanded). */
  press: RecapPress | null;
  /** The chevron points down: a press folds. Only for a button. */
  expanded: boolean;
  /** The short text beside the title. */
  status: RecapStatus | null;
  /** The body holds the waiting group. */
  waitingGroup: boolean;
  did: RecapView["bullets"];
  changed: RecapView["bullets"];
  /** The body has something to show. */
  body: boolean;
};

const none = (): RecapTileView => ({ visible: false, press: null, expanded: false, status: null, waitingGroup: false, did: [], changed: [], body: false });

/** The line a row draws on its own account: a note being written or ready, or something waiting. Empty and failed notes draw none by themselves. */
const draws = (note: NoteKind, waiting: number): boolean => note === "writing" || note === "ready" || waiting > 0;

export function recapTileView({ recap, waiting, open, revealed, atMount }: RecapTileInput): RecapTileView {
  const note = noteKind(recap);
  const mounted = atMount ?? { note, waiting };
  // A line that was on the page when the row mounted stays for as long as the row is mounted.
  const visible = draws(note, waiting) || draws(mounted.note, mounted.waiting);
  if (!visible) return none();
  const bullets = note === "ready" ? recap!.bullets : [];
  // A note that was not there when the row mounted waits for a press.
  const held = note === "ready" && mounted.note !== "ready" && !revealed;
  const showBullets = open && note === "ready" && !held;
  const waitingGroup = open && waiting > 0;
  const press: RecapPress | null = held ? "reveal" : note === "ready" || waiting > 0 ? (open ? "fold" : "unfold") : null;
  const status: RecapStatus | null = note === "writing" ? "writing" : held ? "ready" : note === "empty" || note === "failed" ? note : null;
  return {
    visible,
    press,
    expanded: press === "fold",
    status,
    waitingGroup,
    did: showBullets ? bullets.filter((b) => b.group === "did") : [],
    changed: showBullets ? bullets.filter((b) => b.group === "changed") : [],
    body: showBullets || waitingGroup,
  };
}

/** The time a message was written: the clock for today, the day and the clock before that.
 *  `locale` undefined is the device's own. `now` comes from a hook, never read here. */
export function messageTime(at: number, locale: string | undefined, now: number): string {
  const today = new Date(now).toDateString() === new Date(at).toDateString();
  return new Intl.DateTimeFormat(locale, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}
