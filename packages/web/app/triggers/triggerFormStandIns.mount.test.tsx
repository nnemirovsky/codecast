// What the form shows in place of a stored value it has no control for is what that value is, so picking anything is a
// change; a paused trigger's edited cadence says it stays paused, an overdue one says it is due; two saves in a row, and
// typing while a save is under way, send what was typed and nothing stale.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { getUndoHistory, redoTo, undoEntry, _resetUndoStacks } from "@platform/engine";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { TriggerForm } = await import("./page");

const convex = offlineConvexClient();
const realMutation = convex.mutation.bind(convex);
const OWNER = "users_samvit";
const base = { _id: "tr1", short_id: "tr-1", user_id: OWNER, title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, run_at: Date.now() + 3 * 3_600_000, status: "scheduled", agent_type: "claude", mode: "apply", project_path: "/repo" };
// What the server sends of a trigger that runs as the read-only definition `auditor`: it names no agent of its own and its mode says apply.
const audit = { ...base, agent_type: undefined, mode: "apply", agent_definition: "auditor", definition: { name: "auditor", agent: "claude", mode: "propose" } };

const mounted: Array<() => Promise<void>> = [];
afterEach(async () => { while (mounted.length) await mounted.pop()!(); (convex as any).mutation = realMutation; _resetUndoStacks(); });
const dispatched: Array<[string, any[]]> = [];

async function mount(props: { editTask?: any; seedTask?: any }, viewer = OWNER, onClose: () => void = () => {}) {
  while (mounted.length) await mounted.pop()!(); // one form at a time: the confirm sheet is found by what is outside the form
  dispatched.length = 0;
  useInboxStore.setState({ currentUser: { _id: viewer }, agentTasks: props.editTask ? { [props.editTask._id]: props.editTask } : {}, foreignTriggers: {} } as any);
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); return true; });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const draw = (p: any) => act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={onClose} {...p} /></MemoryRouter>
    </ConvexProvider>,
  ));
  await draw(props);
  // The row changes under an open form (another window, a teammate, the server's own echo).
  const push = async (editTask: any) => { useInboxStore.setState({ agentTasks: { tr1: editTask } } as any); await draw({ editTask }); };
  mounted.push(async () => { await act(async () => root.unmount()); host.remove(); });
  const choose = (label: string, value: string) => act(async () => {
    const el = host.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
  const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return {
    host, button, type, push,
    pickAgent: (id: string) => choose("Agent", id),
    pickRunsOn: (v: string) => choose("Runs on", v),
    agent: () => (host.querySelector('select[aria-label="Agent"]') as HTMLSelectElement).value,
    box: () => host.querySelector('input[type="checkbox"]') as HTMLInputElement | null,
    label: (name: string) => [...host.querySelectorAll("span")].find((s) => s.textContent?.trim().toLowerCase() === name.toLowerCase()),
    text: () => host.textContent ?? "",
    save: async () => { await act(async () => button("Save changes")!.click()); },
    row: () => (useInboxStore.getState() as any).agentTasks.tr1,
    runsOn: () => (host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement | null),
    sheet: () => document.body.textContent!.replace(host.textContent ?? "", ""),
  };
}



/** A new trigger from the form, sent: the args of the create. */
async function created(f: Awaited<ReturnType<typeof mount>>) {
  const sent: any[] = [];
  (convex as any).mutation = async (_ref: unknown, args: any) => { sent.push(args); return { id: "new", short_id: "tr-9" }; };
  await act(async () => f.button("Set trigger")!.click());
  const confirm = [...document.body.querySelectorAll("button")].find((b) => /^Set trigger/.test(b.textContent?.trim() ?? "") && !f.host.contains(b));
  await act(async () => (confirm as HTMLButtonElement).click());
  return sent[0];
}

const titleOf = (f: { host: HTMLElement }) => f.host.querySelector('input[placeholder^="Optional"]') as HTMLInputElement;
const cadenceOf = (f: { host: HTMLElement }) => f.host.querySelector('input[class*="font-mono"]') as HTMLInputElement;
const sentFields = () => dispatched.at(-1)![1][1];

const selectWith = (f: { host: HTMLElement }, option: string) => [...f.host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === option)) as HTMLSelectElement | undefined;
const pickOption = (el: HTMLSelectElement, value: string) => act(async () => { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); });
const eventRow = { ...base, schedule_type: "event", interval_ms: undefined, run_at: undefined, event_filter: { event_type: "nothing_names_this" } };

test("an event filter no shorthand names shows as custom, and picking a named event is a change that is sent", async () => {
  const f = await mount({ editTask: eventRow });
  const select = selectWith(f, "custom")!;
  expect(select.value).toBe("custom");
  await f.type(titleOf(f), "New");
  await f.save();
  expect(sentFields()).toEqual({ title: "New" }); // the filter it has is left as it is
  await pickOption(select, "pr_comment");
  await f.save();
  expect(sentFields()).toMatchObject({ schedule_type: "event", event_filter: expect.objectContaining({ event_type: "pull_request_review_comment" }) });
});

test("a copy of a custom event filter keeps the filter", async () => {
  const sent = await created(await mount({ seedTask: eventRow }));
  expect(sent).toMatchObject({ schedule_type: "event", event_filter: { event_type: "nothing_names_this" } });
});

test("an agent this client does not know shows as itself, and picking claude is a change that is sent", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "somefutureagent" } });
  const select = f.host.querySelector('select[aria-label="Agent"]') as HTMLSelectElement;
  expect(select.value).toBe("somefutureagent");
  await f.pickAgent("claude");
  await f.save();
  expect(sentFields()).toMatchObject({ agent_type: "claude" });
});

test("an interval that is not whole minutes prints exactly, and saving something else leaves it", async () => {
  const f = await mount({ editTask: { ...base, interval_ms: 90_000 } });
  expect(cadenceOf(f).value).toBe("90s");
  await f.type(titleOf(f), "New");
  await f.save();
  expect(sentFields()).toEqual({ title: "New" });
  await f.type(cadenceOf(f), "2m");
  await f.save();
  expect(sentFields()).toMatchObject({ schedule_type: "recurring", interval_ms: 120_000 });
});

test("a paused trigger whose cadence is edited says it stays paused, and an overdue one says it is due", async () => {
  const paused = await mount({ editTask: { ...base, status: "paused" } });
  await paused.type(cadenceOf(paused), "2h");
  expect(paused.text()).toContain("stays paused");
  const overdue = await mount({ editTask: { ...base, run_at: Date.now() - 3_600_000 } });
  expect(overdue.text()).toContain("due now");
  expect(overdue.text()).not.toContain("next run");
});

test("a paused trigger set to now or to an event says it stays paused, and a live one says nothing", async () => {
  const paused = await mount({ editTask: { ...base, status: "paused" } });
  expect(paused.text()).not.toContain("stays paused");
  for (const kind of ["now", "on event"]) {
    await act(async () => paused.button(kind)!.click());
    expect(paused.text()).toContain("stays paused until you resume");
  }
  const live = await mount({ editTask: base });
  await act(async () => live.button("now")!.click());
  expect(live.text()).not.toContain("stays paused");
});

test("undoing a read-only tick puts the mode back", async () => {
  const f = await mount({ editTask: base });
  await act(async () => f.box()!.click());
  await f.save();
  expect(sentFields()).toEqual({ mode: "propose" });
  await act(async () => { undoEntry(getUndoHistory().items[0]!.id); });
  expect(sentFields()).toMatchObject({ mode: "apply" });
  expect(f.row().mode).toBe("apply");
});

test("a definition private to its owner is no row and no read-only claim on a hosted routine or a bound trigger", async () => {
  const hidden = { ...base, agent_type: undefined, definition_private: true, definition_private_mode: "propose" };
  expect((await mount({ editTask: hidden })).text()).toContain("A definition private to its owner");
  const hosted = await mount({ editTask: { ...hidden, hosted_home: true } });
  expect(hosted.text()).not.toContain("A definition private to its owner");
  const bound = await mount({ editTask: { ...hidden, originating_conversation_id: "conv1" } });
  expect(bound.text()).not.toContain("A definition private to its owner");
  expect(bound.box()).toBeNull();
});

test("a hosted routine's edit sends what it touched and nothing about an agent, a pin or a project", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "codecast", hosted_home: true, project_path: undefined } });
  await f.type(titleOf(f), "New");
  await f.save();
  expect(sentFields()).toEqual({ title: "New" });
});

test("two saves in a row each send what was changed since the one before", async () => {
  const f = await mount({ editTask: base });
  await f.type(titleOf(f), "One");
  await f.save();
  expect(sentFields()).toEqual({ title: "One" });
  await f.push({ ...base, title: "One" });
  await f.type(f.host.querySelector("textarea") as HTMLTextAreaElement, "Sweep twice");
  await f.save();
  expect(sentFields()).toEqual({ prompt: "Sweep twice" });
  expect(dispatched.filter(([a]) => a === "editTrigger")).toHaveLength(2);
});

test("a second press while the first save is under way sends nothing", async () => {
  const f = await mount({ editTask: { ...audit, cc_account: undefined } });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); await gate; return true; });
  await f.pickAgent("codex");
  await act(async () => { const b = f.button("Save changes")!; b.click(); b.click(); });
  release();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(dispatched.filter(([a]) => a === "editTriggerChecked")).toHaveLength(1);
});

test("two presses in one batch on a plain edit send one edit", async () => {
  const f = await mount({ editTask: base });
  await f.type(titleOf(f), "Twice");
  await act(async () => { const b = f.button("Save changes")!; b.click(); b.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(dispatched.filter(([a]) => a === "editTrigger")).toHaveLength(1);
});

test("a save that answers after the form was replaced closes nothing", async () => {
  let closed = 0;
  const f = await mount({ editTask: { ...audit, cc_account: undefined } }, OWNER, () => closed++);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); await gate; return true; });
  await f.pickAgent("codex");
  await act(async () => f.button("Save changes")!.click());
  await act(async () => { await mounted.pop()!(); }); // another trigger's form took its place
  release();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(closed).toBe(0);
});

test("typing while an awaited save is under way is kept, and the saved fields are not sent again", async () => {
  let closed = 0;
  const f = await mount({ editTask: { ...audit, cc_account: undefined } }, OWNER, () => closed++);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); await gate; return true; });
  await f.pickAgent("codex");
  await act(async () => f.button("Save changes")!.click());
  await f.type(titleOf(f), "Typed meanwhile");
  release();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(closed).toBe(0); // the form stays open: there is something the person has not saved
  expect(titleOf(f).value).toBe("Typed meanwhile");
  await f.push({ ...audit, cc_account: undefined, agent_type: "codex" }); // the optimistic edit reaches the row
  expect(f.agent()).toBe("codex");
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); return true; });
  await f.save();
  expect(sentFields()).toEqual({ title: "Typed meanwhile" });
});

test("what a save sent is not sent again by the next one, even before the row shows it", async () => {
  const f = await mount({ editTask: { ...audit, cc_account: undefined } }, OWNER);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); await gate; return true; });
  await f.pickAgent("codex");
  await act(async () => f.button("Save changes")!.click());
  await f.type(titleOf(f), "Typed meanwhile");
  release();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); return true; });
  await f.save();
  expect(sentFields()).toEqual({ title: "Typed meanwhile" });
});

test("a redo of a once time that has passed by then pauses the trigger instead of running it, and says what went to the server", async () => {
  const f = await mount({ editTask: { ...base, schedule_type: "once", interval_ms: undefined, run_at: Date.now() + 3_600_000 } });
  await f.type(titleOf(f), "Soon"); // an edit of the time alone records no undo
  await f.type(cadenceOf(f), "1m");
  await f.save();
  const entry = getUndoHistory().items[0]!.id;
  await act(async () => { undoEntry(entry); });
  expect(f.row().status).toBe("scheduled");
  setSystemTime(new Date(Date.now() + 90_000));
  try {
    await act(async () => { redoTo(entry); });
  } finally {
    setSystemTime();
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const sent = dispatched.at(-1)!;
  expect(sent[0]).toBe("editTrigger");
  expect(f.row().status).toBe("paused");
});
