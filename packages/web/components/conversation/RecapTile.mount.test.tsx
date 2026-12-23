// The "Since you looked" tile under the stopped-here line: due by the person's
// settings, collapsed to one line or open, remembered per session, with what is
// waiting on them taken only from the session's own open items (a decision
// row, an AskUserQuestion, a permission prompt: the real hook over the real
// store) and every other bullet tied to a message. The tile only reads the
// note (the session feeds and asks for it: hooks/useRecapSession), and draws
// by recapTileView's table: one line while the note is written, a note that
// lands waits for a press, a row that mounts with a note draws it open.
// Run: bun test components/conversation/RecapTile.mount.test.tsx
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "../__tests__/mockInboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
restoreInboxStoreAfterAll();

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const { create } = await import("zustand");
const store = create<any>((set) => ({
  clientState: { ui: {} },
  updateClientUI: (partial: Record<string, unknown>) => set((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, ...partial } } })),
}));
mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore: store }));

type Recap = { status: "pending" | "ready" | "failed"; mode: "messages" | "summaries" | null; bullets: any[]; point: number } | null | undefined;
let recap: Recap;
const recapRead: Array<{ id: string | undefined; point: number }> = [];
const realRecap = { ...(await import("../../hooks/useRecap")) };
// A note the test changes while the row is mounted: the real tile reads the store, and this stands in for it.
const listeners = new Set<() => void>();
const setRecap = async (next: Recap) => { recap = next; await React.act(async () => { for (const fn of [...listeners]) fn(); }); };
mock.module("../../hooks/useRecap", () => ({
  ...realRecap,
  useRecap: (id: string | undefined, point: number) => {
    recapRead.push({ id, point });
    const [, bump] = React.useState(0);
    React.useEffect(() => { const fn = () => bump((n) => n + 1); listeners.add(fn); return () => { listeners.delete(fn); }; }, []);
    return recap ?? undefined;
  },
}));
// What is waiting is read the real way: the real hook (useTrackedStore and all) over the store's own rows.
const setWorld = (world: { decisions?: Record<string, any>; sessions?: Record<string, any> }) =>
  store.setState({ sessionDecisions: world.decisions ?? {}, sessions: world.sessions ?? {}, questionResolutions: {}, currentUser: { _id: "me" } } as any);
const answered: number[] = [];
mock.module("../../hooks/useDecisionAnswer", () => ({
  useDecisionAnswer: (item: any) => ({
    question: item.question,
    options: item.options.map((o: any, index: number) => ({ ...o, index })),
    answer: (index: number) => { answered.push(index); },
    held: () => undefined,
    isPermissionCard: item.source === "permission",
    isInfraDialog: false,
  }),
}));
const jumps: Array<[string, string]> = [];
mock.module("../../lib/openSessionAtMessage", () => ({ openSessionAtMessage: (c: string, m: string) => jumps.push([c, m]), isOnThreadRoute: () => true }));
const { createRoot } = await import("react-dom/client");
const { RecapTile } = await import("./RecapTile");

const visit = (new_count: number) => ({ until: Date.now() - 3_600_000, surface: "ios", new_count, more: false });
const bullets = [
  { group: "did", text: "Raised the retry cap to 8", message_id: "m-did", at: 1, line: 2 },
  { group: "changed", text: "All sync tests pass", message_id: "m-changed", at: 2, line: 3 },
];
const decisionRow = (id: string, question: string, conversation_id = "c1") => ({ _id: id, conversation_id, status: "pending", question, options: [{ label: "Yes" }, { label: "Not now" }], blocking: true, created_at: 1 });
const sessionRow = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, title: `Session ${id}`, agent_type: "claude_code", updated_at: 1, ...extra });

let root: ReturnType<typeof createRoot>;
const container = () => document.getElementById("root")!;
async function show(v = visit(34), id = "c1") {
  root = createRoot(container());
  await React.act(async () => root.render(React.createElement(RecapTile, { conversationId: id, visit: v })));
}
const click = (el: Element | null) => React.act(async () => { el!.dispatchEvent(new (dom.window as any).MouseEvent("click", { bubbles: true })); });
const text = () => container().textContent ?? "";
const ui = () => store.getState().clientState.ui;

beforeEach(async () => {
  if (root) await React.act(async () => root.unmount());
  store.setState({ clientState: { ui: {} } });
  recap = { status: "ready", mode: "messages", bullets, point: 1 };
  setWorld({});
  recapRead.length = 0;
  listeners.clear();
  answered.length = 0;
  jumps.length = 0;
});

describe("when the tile is due", () => {
  test("a session under the person's N draws nothing and asks for nothing", async () => {
    await show(visit(9));
    expect(container().querySelector("[data-recap-tile]")).toBeNull();
    expect(recapRead).toEqual([]);
  });

  test("the session's own choice wins over the default, in both directions", async () => {
    store.setState({ clientState: { ui: { recap_mode: "off", recap_sessions: { c1: "always" } } } });
    await show(visit(2));
    expect(container().querySelector("[data-recap-tile]")).not.toBeNull();
    await React.act(async () => root.unmount());

    store.setState({ clientState: { ui: { recap_mode: "always", recap_sessions: { c1: "off" } } } });
    await show(visit(50));
    expect(container().querySelector("[data-recap-tile]")).toBeNull();
    await React.act(async () => root.unmount());

    // Another session keeps the default.
    await show(visit(50), "c2");
    expect(container().querySelector("[data-recap-tile]")).not.toBeNull();
  });
});

describe("collapsed and open", () => {
  test("open it reads the groups, collapsed it is one line with the count", async () => {
    await show();
    expect(container().querySelector("[data-recap-tile]")?.getAttribute("data-open")).toBe("true");
    expect(text()).toContain("Since you looked");
    expect(text()).toContain("34 new");
    expect(text()).toContain("What the agent did");
    expect(text()).toContain("Raised the retry cap to 8");
    expect(text()).toContain("What changed");
    expect(recapRead.at(-1)).toMatchObject({ id: "c1", point: expect.any(Number) });

    await click(container().querySelector("[data-recap-tile] > button"));
    expect(container().querySelector("[data-recap-tile]")?.getAttribute("data-open")).toBe("false");
    expect(text()).toContain("Since you looked");
    expect(text()).toContain("34 new");
    expect(text()).not.toContain("Raised the retry cap to 8");
  });

  test("the fold is remembered for that session only", async () => {
    await show();
    await click(container().querySelector("[data-recap-tile] > button"));
    expect(ui().recap_folded).toEqual({ c1: true });
    await React.act(async () => root.unmount());

    await show();
    expect(container().querySelector("[data-recap-tile]")?.getAttribute("data-open")).toBe("false");
    await React.act(async () => root.unmount());
    await show(visit(34), "c2");
    expect(container().querySelector("[data-recap-tile]")?.getAttribute("data-open")).toBe("true");

    await click(container().querySelector("[data-recap-tile] > button"));
    await React.act(async () => root.unmount());
    await show();
    await click(container().querySelector("[data-recap-tile] > button"));
    expect(ui().recap_folded).toEqual({ c2: true });
  });
});

describe("what is waiting on the person", () => {
  test("an open decision row of the session comes with its own answer controls", async () => {
    setWorld({ decisions: { d1: decisionRow("d1", "Ship the retry change?") }, sessions: { c1: sessionRow("c1") } });
    await show();
    expect(container().querySelector("[data-recap-group=waiting]")).not.toBeNull();
    expect(text()).toContain("Ship the retry change?");
    expect(text()).toContain("1 waiting");
    await click(container().querySelector("[data-recap-waiting] button[data-option='1']"));
    expect(answered).toEqual([1]);
  });

  test("an AskUserQuestion the session is parked on is waiting too, through the same builder as the queue", async () => {
    setWorld({ sessions: { c1: sessionRow("c1", { awaiting_input: true, title: "Pick a database" }) } });
    await show();
    expect(container().querySelector("[data-recap-waiting='ask:c1']")).not.toBeNull();
    expect(text()).toContain("Pick a database");
    expect(text()).toContain("1 waiting");
  });

  test("a permission prompt opens its card: the one of this session, not another pane's", async () => {
    setWorld({ sessions: { c1: sessionRow("c1", { agent_status: "permission_blocked", title: "Run the migration?" }) } });
    const here = document.createElement("div");
    here.setAttribute("data-session-decision", "c1");
    const other = document.createElement("div");
    other.setAttribute("data-session-decision", "c2");
    // Another pane's card comes first in the document.
    document.body.prepend(other);
    document.body.append(here);
    const scrolled: string[] = [];
    (other as any).scrollIntoView = () => scrolled.push("c2");
    (here as any).scrollIntoView = () => scrolled.push("c1");
    try {
      await show();
      expect(container().querySelector("[data-recap-waiting='ask:c1']")).not.toBeNull();
      expect(container().querySelector("[data-option]")).toBeNull();
      const open = container().querySelector("[data-recap-waiting] button")!;
      expect(open.textContent).toBe("Open");
      await click(open);
      expect(scrolled).toEqual(["c1"]);
    } finally {
      other.remove();
      here.remove();
    }
  });

  test("another session's items, a decision asked of someone else, and a prompt its agent owner answers are not waiting on this person", async () => {
    setWorld({
      decisions: { dx: decisionRow("dx", "Other session's question", "c2"), dy: { ...decisionRow("dy", "Asked of a teammate"), asked_user_ids: ["mate"] } },
      sessions: { c1: sessionRow("c1"), c2: sessionRow("c2", { awaiting_input: true }) },
    });
    await show();
    expect(container().querySelector("[data-recap-group=waiting]")).toBeNull();
    expect(text()).not.toContain("waiting");
  });

  test("a note never adds to the waiting group, whatever its bullets say", async () => {
    recap = { status: "ready", mode: "messages", point: 1, bullets };
    await show();
    expect(container().querySelector("[data-recap-group=waiting]")).toBeNull();
    expect(container().querySelector("[data-recap-group=did]")).not.toBeNull();
  });
});

describe("the bullets", () => {
  test("each carries a chip that jumps to its message, as Ask's chips do", async () => {
    await show();
    const chips = [...container().querySelectorAll("[data-recap-bullet] [data-cite-id]")];
    expect(chips.map((c) => c.getAttribute("data-cite-id"))).toEqual(["m-did", "m-changed"]);
    await click(chips[1]);
    expect(jumps).toEqual([["c1", "m-changed"]]);
  });

  test("a chip reads the message's time, never a `msg N` that could be taken for Ask's number, even when the note counted its own lines", async () => {
    recap = { status: "ready", mode: "messages", point: 1, bullets: [
      { group: "did", text: "Reworked the retry loop", message_id: "m-s", at: Date.UTC(2020, 0, 5, 14, 5), line: 7 },
      { group: "changed", text: "Today's change", message_id: "m-t", at: Date.now() - 60_000, line: 8 },
    ] };
    await show();
    const chips = [...container().querySelectorAll("[data-recap-bullet] [data-cite-id]")];
    expect(chips.map((c) => c.getAttribute("data-cite-id"))).toEqual(["m-s", "m-t"]);
    for (const chip of chips) {
      expect(chip.textContent).not.toContain("msg");
      expect(chip.textContent).toMatch(/\d:\d\d/);
    }
    // An earlier day names the day too.
    expect(chips[0].textContent).toMatch(/Jan/);
  });
});

describe("what the tile draws for a note that is not ready", () => {
  const header = () => container().querySelector("[data-recap-tile]")?.firstElementChild as HTMLElement | null;
  const status = () => container().querySelector("[data-recap-status]")?.getAttribute("data-recap-status");

  test("a failed note keeps the tile for what is waiting, with no skeleton, and a row that mounts with nothing waiting draws nothing", async () => {
    recap = { status: "failed", mode: null, bullets: [], point: 1 };
    setWorld({ decisions: { d1: decisionRow("d1", "Ship it?") }, sessions: { c1: sessionRow("c1") } });
    await show();
    expect(container().querySelector("[data-recap-tile]")).not.toBeNull();
    expect(text()).toContain("Ship it?");
    expect(container().querySelector("[data-recap-loading]")).toBeNull();
    expect(container().querySelector("[data-recap-group=did]")).toBeNull();
    await React.act(async () => root.unmount());

    setWorld({});
    await show();
    expect(container().querySelector("[data-recap-tile]")).toBeNull();
  });

  test("a note being written again keeps showing its old bullets, with no pulse", async () => {
    recap = { status: "pending", mode: "messages", bullets, point: 1 };
    await show();
    expect(text()).toContain("Raised the retry cap to 8");
    expect(text()).toContain("All sync tests pass");
    expect(container().querySelector("[data-recap-loading]")).toBeNull();
  });

  test("a rewrite that failed still shows the old note, and a failed first note mounts as nothing", async () => {
    recap = { status: "failed", mode: "messages", bullets, point: 1 };
    await show();
    expect(text()).toContain("Raised the retry cap to 8");
    await React.act(async () => root.unmount());
    recap = { status: "failed", mode: null, bullets: [], point: 1 };
    await show();
    expect(container().querySelector("[data-recap-tile]")).toBeNull();
  });

  test("a note with nothing to say mounts as nothing, folded or open", async () => {
    recap = { status: "ready", mode: "messages", bullets: [], point: 1 };
    await show();
    expect(container().querySelector("[data-recap-tile]")).toBeNull();
    await React.act(async () => root.unmount());
    store.setState({ clientState: { ui: { recap_folded: { c1: true } } } });
    await show();
    expect(container().querySelector("[data-recap-tile]")).toBeNull();
  });

  test("while the note is being written the tile is one line: the title, a pulse and no body, and the header is not a button", async () => {
    recap = undefined;
    await show();
    const tile = container().querySelector("[data-recap-tile]")!;
    expect(tile).not.toBeNull();
    expect(status()).toBe("writing");
    expect(text()).toContain("Writing the note");
    expect(container().querySelector("[data-recap-loading]")?.getAttribute("class")).toMatch(/motion-safe:animate-pulse/);
    expect(tile.querySelector("button")).toBeNull();
    expect(tile.querySelector("[aria-expanded]")).toBeNull();
    expect(tile.querySelector("svg")).toBeNull();
    expect(tile.children).toHaveLength(1);
    expect(tile.getAttribute("data-open")).toBe("false");
  });

  test("the line is the same height before and after: the header keeps its minimum height whatever it holds", async () => {
    recap = undefined;
    await show();
    const writing = header()!.className.match(/min-h-\S+/)?.[0];
    await setRecap({ status: "ready", mode: "messages", bullets, point: 1 });
    expect(header()!.className.match(/min-h-\S+/)?.[0]).toBe(writing);
    expect(writing).toBeTruthy();
  });

  test("a note that lands while the line is on the page opens nothing: the line says it is ready, and a press opens it", async () => {
    recap = undefined;
    await show();
    const before = container().querySelector("[data-recap-tile]")!.children.length;
    await setRecap({ status: "ready", mode: "messages", bullets, point: 1 });
    expect(status()).toBe("ready");
    expect(text()).toContain("Note ready");
    expect(container().querySelector("[data-recap-tile]")!.children.length).toBe(before);
    expect(text()).not.toContain("Raised the retry cap to 8");
    expect(container().querySelector("[data-recap-loading]")).toBeNull();
    const button = container().querySelector("[data-recap-tile] > button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await click(button);
    expect(text()).toContain("Raised the retry cap to 8");
    expect(container().querySelector("[data-recap-tile] > button")?.getAttribute("aria-expanded")).toBe("true");
    // The press opened a held note, it did not fold the tile.
    expect(ui().recap_folded).toBeUndefined();
  });

  test("a press on a held note also opens a tile that was folded", async () => {
    store.setState({ clientState: { ui: { recap_folded: { c1: true } } } });
    recap = undefined;
    await show();
    await setRecap({ status: "ready", mode: "messages", bullets, point: 1 });
    await click(container().querySelector("[data-recap-tile] > button"));
    expect(text()).toContain("Raised the retry cap to 8");
    expect(ui().recap_folded).toEqual({});
  });

  test("a row that mounts after the note landed draws it open, whatever the first row did", async () => {
    recap = undefined;
    await show();
    await setRecap({ status: "ready", mode: "messages", bullets, point: 1 });
    await React.act(async () => root.unmount());
    await show();
    expect(text()).toContain("Raised the retry cap to 8");
    expect(container().querySelector("[data-recap-tile]")?.getAttribute("data-open")).toBe("true");
    expect(status()).toBeUndefined();
  });

  test("a note that failed or came back empty while the line is on the page leaves the line with a quiet word, not a button", async () => {
    for (const [next, word] of [
      [{ status: "failed", mode: null, bullets: [], point: 1 }, "failed"],
      [{ status: "ready", mode: "messages", bullets: [], point: 1 }, "empty"],
    ] as const) {
      recap = undefined;
      await show();
      await setRecap(next as any);
      const tile = container().querySelector("[data-recap-tile]")!;
      expect(tile).not.toBeNull();
      expect(status()).toBe(word);
      expect(container().querySelector("[data-recap-loading]")).toBeNull();
      expect(tile.querySelector("button")).toBeNull();
      expect(tile.querySelector("[aria-expanded]")).toBeNull();
      expect(tile.querySelector("svg")).toBeNull();
      expect(tile.children).toHaveLength(1);
      await React.act(async () => root.unmount());
      // A row that mounts after that draws nothing.
      await show();
      expect(container().querySelector("[data-recap-tile]")).toBeNull();
      await React.act(async () => root.unmount());
    }
  });

  test("the header is never a button with nothing under it, in any state the note and the fold can be in", async () => {
    const states: Recap[] = [undefined, { status: "pending", mode: null, bullets: [], point: 1 }, { status: "ready", mode: "messages", bullets, point: 1 }, { status: "ready", mode: "messages", bullets: [], point: 1 }, { status: "failed", mode: null, bullets: [], point: 1 }];
    for (const first of states) for (const next of states) for (const folded of [false, true]) for (const waiting of [false, true]) {
      store.setState({ clientState: { ui: folded ? { recap_folded: { c1: true } } : {} } });
      setWorld(waiting ? { decisions: { d1: decisionRow("d1", "Ship it?") }, sessions: { c1: sessionRow("c1") } } : {});
      recap = first;
      await show();
      await setRecap(next);
      const tile = container().querySelector("[data-recap-tile]");
      if (tile) {
        const button = tile.querySelector(":scope > button");
        const somethingToShow = waiting || (next?.bullets.length ?? 0) > 0;
        expect(!!button).toBe(somethingToShow);
        // A chevron pointing down always has a body under it.
        if (button?.getAttribute("aria-expanded") === "true") expect(tile.children.length).toBe(2);
      }
      await React.act(async () => root.unmount());
    }
  });

  test("the header's fill and ring follow the card: its own corners, the app's ring, keyboard focus only, nothing clipping the card", async () => {
    await show();
    const section = container().querySelector("[data-recap-tile]")!;
    const button = section.querySelector(":scope > button")!;
    const cls = button.className;
    expect(section.className).not.toMatch(/overflow-hidden/);
    expect(section.className).toMatch(/modern:rounded-card/);
    expect(cls).toMatch(/rounded-t-\[7px\]/);
    expect(cls).toMatch(/modern:rounded-t-\[9px\]/);
    expect(cls).toContain("focus-visible:outline");
    expect(cls).toContain("modern:focus-visible:outline");
    expect(cls).not.toMatch(/(?<![-:])focus:outline|(?<![-:])focus:ring/);
    // Closed, all four corners are the card's.
    await click(button);
    expect(container().querySelector("[data-recap-tile] > button")!.className).toMatch(/(^|\s)rounded-\[7px\]/);
  });

  test("while the note is on its way the open items already answer", async () => {
    recap = { status: "pending", mode: null, bullets: [], point: 1 };
    setWorld({ decisions: { d1: decisionRow("d1", "Ship it?") }, sessions: { c1: sessionRow("c1") } });
    await show();
    expect(container().querySelector("[data-recap-loading]")).not.toBeNull();
    expect(text()).toContain("Ship it?");
  });
});
