// An edit sends only what the person touched in this form, measured against the values it opened with: a change made to
// the trigger while the form is open is shown as it is and is neither undone nor restated by a save of something else.
// A session-bound trigger has no picker and no read-only claim, a copy reads its definition as its maker does, and the
// sheet of a read-only copy does not say it applies changes.
import { afterEach, expect, test } from "bun:test";
import { getUndoHistory, undoEntry, _resetUndoStacks } from "@platform/engine";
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

async function mount(props: { editTask?: any; seedTask?: any }, viewer = OWNER) {
  while (mounted.length) await mounted.pop()!(); // one form at a time: the confirm sheet is found by what is outside the form
  dispatched.length = 0;
  useInboxStore.setState({ currentUser: { _id: viewer }, agentTasks: props.editTask ? { [props.editTask._id]: props.editTask } : {}, foreignTriggers: {} } as any);
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { dispatched.push([action, args]); return true; });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const draw = (p: any) => act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => {}} {...p} /></MemoryRouter>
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
const mate = "users_mate";

test("an edit that touches only the title sends the title, whatever pin, agent or definition the row took meanwhile", async () => {
  const f = await mount({ editTask: base });
  await f.push({ ...base, cc_account: "work" });
  expect(f.runsOn()!.selectedOptions[0]!.textContent).toContain("work"); // an untouched field shows the row as it is now
  await f.type(titleOf(f), "New");
  await f.save();
  expect(sentFields()).toEqual({ title: "New" });

  const held = await mount({ editTask: { ...base, cc_account: "work" } });
  await held.push({ ...base, cc_account: "home" });
  await held.type(titleOf(held), "New");
  await held.save();
  expect(sentFields()).toEqual({ title: "New" });

  const profile = await mount({ editTask: { ...base, cc_account: "work" } });
  await profile.push({ ...base, claude_profile: "claude-go" });
  await profile.type(titleOf(profile), "New");
  await profile.save();
  expect(sentFields()).toEqual({ title: "New" });

  const moved = await mount({ editTask: audit });
  await moved.push({ ...audit, definition: { name: "auditor", agent: "codex", mode: "apply" } });
  expect(moved.agent()).toBe("codex");
  await moved.type(titleOf(moved), "New");
  await moved.save();
  expect(sentFields()).toEqual({ title: "New" });
});

test("a pin the person picked is sent even when the row took another meanwhile", async () => {
  const f = await mount({ editTask: { ...base, cc_account: "work" } });
  await f.pickRunsOn("login");
  await f.push({ ...base, cc_account: "home" });
  await f.save();
  expect(sentFields()).toEqual({ cc_account: "" });
});

test("a once trigger keeps its time when a save touches only the title, however long the form was open", async () => {
  const once = { ...base, schedule_type: "once", interval_ms: undefined, run_at: Date.now() + 3 * 3_600_000 };
  const f = await mount({ editTask: once });
  const real = Date.now;
  Date.now = () => real() + 10 * 60_000;
  try {
    await f.push({ ...once, display_title: "x" });
    await f.type(titleOf(f), "New");
    await f.save();
  } finally { Date.now = real; }
  expect(sentFields()).toEqual({ title: "New" });
  expect(f.row().run_at).toBe(once.run_at);
});

test("a change of the event is sent, and a copy sends its cadence", async () => {
  const onEvent = { ...base, schedule_type: "event", interval_ms: undefined, run_at: undefined, event_filter: { event_type: "pr_comment" } };
  const f = await mount({ editTask: onEvent });
  const select = [...f.host.querySelectorAll("select")].find((el) => [...el.options].some((o) => o.value === "pr_comment")) as HTMLSelectElement;
  const other = [...(select?.options ?? [])].find((o) => o.value !== "pr_comment")!;
  await act(async () => { select!.value = other.value; select!.dispatchEvent(new Event("change", { bubbles: true })); });
  await f.save();
  expect(sentFields()).toMatchObject({ schedule_type: "event", event_filter: expect.objectContaining({ event_type: other.value }) });

  expect(await created(await mount({ seedTask: base }))).toMatchObject({ schedule_type: "recurring", interval_ms: 86_400_000 });
});

test("an edit's prompt and title are trimmed, and a title left as it was is not sent", async () => {
  const f = await mount({ editTask: base });
  await f.type(f.host.querySelector("textarea") as HTMLTextAreaElement, "  Sweep again  ");
  await f.save();
  expect(sentFields()).toEqual({ prompt: "Sweep again" });
});

test("a definition that is not read-only claims no read-only, and one that is gone is said to be gone only when it is", async () => {
  const f = await mount({ editTask: { ...audit, definition: { name: "auditor", agent: "claude", mode: "apply" } } });
  expect(f.text()).toContain("auditor");
  expect(f.text()).not.toContain("set by the definition");
  expect(f.text()).not.toContain("no longer exists");
  expect(f.box()!.disabled).toBe(false);
  const gone = await mount({ editTask: { ...audit, definition: undefined } });
  expect(gone.text()).toContain("no longer exists");
  // Not the owner's row: whether the definition exists is not for a teammate to read off the form.
  const theirs = await mount({ editTask: { ...audit, definition: undefined } }, mate);
  expect(theirs.text()).not.toContain("no longer exists");
});

test("a teammate's trigger whose definition is private says so, names none, and its copy says it comes without the limits", async () => {
  const hidden = { ...audit, agent_definition: undefined, definition: undefined, definition_private: true };
  const edit = await mount({ editTask: hidden }, mate);
  expect(edit.text()).toContain("A definition private to its owner");
  expect(edit.text()).not.toContain("auditor");
  const copy = await mount({ seedTask: { ...hidden, mode: "apply" } }, mate);
  expect(copy.text()).toContain("does not come with the copy");
  expect((await created(copy)).agent_definition).toBeUndefined();
});

test("a copy of a trigger whose definition is gone can leave the definition off, and a copy is read as its maker reads the name", async () => {
  const gone = await mount({ seedTask: { ...audit, definition: undefined } });
  expect(gone.text()).toContain("no longer exists");
  await act(async () => gone.button("Leave it off")!.click());
  expect(gone.label("Runs as")).toBeUndefined();
  expect((await created(gone)).agent_definition).toBeUndefined();

  const theirs = { ...audit, user_id: "users_other", definition: { name: "auditor", agent: "claude", mode: "propose" }, viewer_definition: { name: "auditor", agent: "codex", mode: "apply" } };
  const copy = await mount({ seedTask: theirs }, mate);
  expect(copy.agent()).toBe("codex");
  expect(copy.text()).not.toContain("set by the definition");
});

test("a trigger that runs inside a session shows no picker, says whose account it uses, and claims no read-only from a definition", async () => {
  const f = await mount({ editTask: { ...base, originating_conversation_id: "conv1", agent_definition: "auditor", definition: { name: "auditor", mode: "propose" } } });
  expect(f.runsOn()).toBeNull();
  expect(f.text()).toContain("Its session's own account");
  expect(f.text()).not.toContain("set by the definition");
});

test("the sheet of a copy that is read-only because of its definition does not say it applies changes", async () => {
  const f = await mount({ seedTask: audit });
  await act(async () => f.button("Set trigger")!.click());
  expect(f.sheet()).not.toContain("Applies changes");
  const plain = await mount({ seedTask: base });
  await act(async () => plain.button("Set trigger")!.click());
  expect(plain.sheet()).toContain("Applies changes");
});

test("undoing a switch of agent puts back the agent that was absent and the pin together", async () => {
  const f = await mount({ editTask: { ...audit, definition: { name: "auditor", mode: "apply" }, cc_account: "work" } });
  await f.pickAgent("codex");
  await f.save();
  expect(f.row()).toMatchObject({ agent_type: "codex" });
  expect(f.row().cc_account).toBeUndefined();
  await act(async () => { undoEntry(getUndoHistory().items[0]!.id); });
  expect(sentFields()).toEqual({ agent_type: "", cc_account: "work" });
  expect(f.row().agent_type).toBeUndefined();
  expect(f.row().cc_account).toBe("work");
});

test("undoing the new time of a once trigger whose time had passed puts the old time back", async () => {
  const past = Date.now() - 3_600_000;
  const f = await mount({ editTask: { ...base, schedule_type: "once", interval_ms: undefined, run_at: past } });
  await f.type(cadenceOf(f), "5d");
  await f.save();
  expect(f.row().run_at).toBeGreaterThan(Date.now() + 4 * 86_400_000);
  await act(async () => { undoEntry(getUndoHistory().items[0]!.id); });
  expect(sentFields()).toMatchObject({ schedule_type: "once", run_at: past });
  expect(f.row().run_at).toBe(past);
});
