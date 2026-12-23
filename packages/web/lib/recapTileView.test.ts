// What the "Since you looked" tile draws (recapTileView), one decision for web and phone.
// Each test is one row of the table in recapTileView.ts's header.
// Run: bun test lib/recapTileView.test.ts
import { describe, expect, test } from "bun:test";
import { messageTime, noteKind, recapTileView, type NoteKind, type RecapAtMount } from "./recapTileView";

const did = { group: "did" as const, text: "ran the tests", message_id: "m1", at: 1 };
const changed = { group: "changed" as const, text: "edited a.ts", message_id: "m2", at: 2 };
const note = (status: "pending" | "ready" | "failed", bullets: Array<typeof did | typeof changed> = []) => ({ status, bullets });
const NOTES: Record<NoteKind, ReturnType<typeof note> | null> = {
  writing: null,
  ready: note("ready", [did, changed]),
  empty: note("ready"),
  failed: note("failed"),
};
const mount = (n: NoteKind, waiting = 0): RecapAtMount => ({ note: n, waiting });
/** One state of the table: the note now, what the row mounted with, the waiting count, the fold, the press. */
const view = (n: NoteKind, o: { waiting?: number; open?: boolean; revealed?: boolean; at?: RecapAtMount | null } = {}) =>
  recapTileView({ recap: NOTES[n], waiting: o.waiting ?? 0, open: o.open ?? true, revealed: o.revealed ?? false, atMount: o.at === undefined ? mount(n, o.waiting ?? 0) : o.at });

describe("the kinds of note", () => {
  test("no note, a pending one and a loading one are being written", () => {
    for (const recap of [null, undefined, note("pending")]) expect(noteKind(recap)).toBe("writing");
  });
  test("bullets make a note ready whatever its status: a rewrite in progress or a failed one keeps the old bullets", () => {
    for (const status of ["ready", "pending", "failed"] as const) expect(noteKind(note(status, [did]))).toBe("ready");
  });
  test("a ready note with no bullets is empty, a failed one with none is failed", () => {
    expect(noteKind(note("ready"))).toBe("empty");
    expect(noteKind(note("failed"))).toBe("failed");
  });
});

describe("while the note is being written the tile is one line", () => {
  test("nothing waiting: a line with the pulse, no button, no chevron, no body", () => {
    for (const open of [true, false]) {
      const v = view("writing", { open });
      expect(v).toMatchObject({ visible: true, press: null, expanded: false, status: "writing", body: false, waitingGroup: false });
      expect(v.did).toEqual([]);
    }
  });
  test("with something waiting and the tile open, the waiting shows and the header folds it", () => {
    expect(view("writing", { waiting: 2 })).toMatchObject({ visible: true, press: "fold", expanded: true, status: "writing", body: true, waitingGroup: true });
  });
  test("with something waiting and the tile folded, the header opens it", () => {
    expect(view("writing", { waiting: 2, open: false })).toMatchObject({ visible: true, press: "unfold", expanded: false, status: "writing", body: false });
  });
});

describe("a row that mounts with a note draws it", () => {
  test("open: the bullets, and the header folds", () => {
    const v = view("ready");
    expect(v).toMatchObject({ visible: true, press: "fold", expanded: true, status: null, body: true, waitingGroup: false });
    expect(v.did).toEqual([did]);
    expect(v.changed).toEqual([changed]);
  });
  test("open with something waiting: waiting first, then the bullets", () => {
    expect(view("ready", { waiting: 1 })).toMatchObject({ press: "fold", body: true, waitingGroup: true, did: [did], changed: [changed] });
  });
  test("folded: one line, and the header opens it", () => {
    const v = view("ready", { open: false });
    expect(v).toMatchObject({ visible: true, press: "unfold", expanded: false, body: false });
    expect(v.did).toEqual([]);
  });
});

describe("a note that lands while the line is on the page waits for a press", () => {
  const late = (o: { waiting?: number; open?: boolean; revealed?: boolean } = {}) => view("ready", { ...o, at: mount("writing", o.waiting ?? 0) });
  test("the line says it is ready, and the header is the button that opens it, with no body", () => {
    const v = late();
    expect(v).toMatchObject({ visible: true, press: "reveal", expanded: false, status: "ready", body: false });
    expect(v.did).toEqual([]);
    expect(v.changed).toEqual([]);
  });
  test("with something waiting and the tile open, the waiting stays and the bullets are held", () => {
    expect(late({ waiting: 1 })).toMatchObject({ press: "reveal", status: "ready", body: true, waitingGroup: true, did: [], changed: [] });
  });
  test("a folded tile is held too, and the press opens it", () => {
    expect(late({ open: false })).toMatchObject({ press: "reveal", status: "ready", body: false });
  });
  test("after the press the bullets are drawn and the header folds", () => {
    const v = late({ revealed: true });
    expect(v).toMatchObject({ press: "fold", expanded: true, status: null, body: true, did: [did], changed: [changed] });
  });
  test("a note that was empty or failed at mount, with nothing drawn, is held the same way when it lands", () => {
    for (const first of ["empty", "failed"] as const) expect(view("ready", { at: mount(first) })).toMatchObject({ visible: true, press: "reveal", status: "ready", body: false });
  });
});

describe("a note with nothing to show", () => {
  test("a row that mounts with an empty or failed note and nothing waiting draws nothing", () => {
    for (const n of ["empty", "failed"] as const) for (const open of [true, false]) expect(view(n, { open }).visible).toBe(false);
  });
  test("one that was being written when it mounted keeps its line, with a quiet word, no button and no chevron", () => {
    for (const n of ["empty", "failed"] as const) {
      const v = view(n, { at: mount("writing") });
      expect(v).toMatchObject({ visible: true, press: null, expanded: false, status: n, body: false, waitingGroup: false });
    }
  });
  test("a line that was drawn for what waited on the person stays when that is answered", () => {
    expect(view("failed", { at: mount("failed", 1) })).toMatchObject({ visible: true, press: null, status: "failed", body: false });
  });
  test("what waits on the person shows whatever happened to the note, and the header folds it", () => {
    for (const n of ["empty", "failed"] as const) {
      expect(view(n, { waiting: 2 })).toMatchObject({ visible: true, press: "fold", expanded: true, status: n, body: true, waitingGroup: true });
      expect(view(n, { waiting: 2, open: false })).toMatchObject({ visible: true, press: "unfold", expanded: false, status: n, body: false });
    }
  });
});

describe("a header is a button only when a press shows something", () => {
  test("every state with a button has a body to open or fold, or a note to reveal", () => {
    for (const n of ["writing", "ready", "empty", "failed"] as const) {
      for (const waiting of [0, 1]) for (const open of [true, false]) for (const revealed of [true, false]) for (const first of ["writing", "ready", "empty", "failed"] as const) {
        const v = view(n, { waiting, open, revealed, at: mount(first, waiting) });
        if (!v.visible) continue;
        const somethingToShow = waiting > 0 || n === "ready";
        expect(v.press !== null).toBe(somethingToShow);
        // The chevron never points down over nothing.
        if (v.expanded) expect(v.body).toBe(true);
      }
    }
  });
});

describe("the message time", () => {
  const at = new Date(2026, 11, 18, 14, 5).getTime();
  test("the clock for today", () => {
    const label = messageTime(at, "en-US", new Date(2026, 11, 18, 23, 0).getTime());
    expect(label).toBe("2:05 PM");
  });
  test("the day and the clock before today, taken from the `now` it is given", () => {
    expect(messageTime(at, "en-US", new Date(2026, 11, 19, 9, 0).getTime())).toBe("Dec 18, 2:05 PM");
    // The same instant reads as today once `now` is that day.
    expect(messageTime(at, "en-US", at + 1000)).toBe("2:05 PM");
  });
});
