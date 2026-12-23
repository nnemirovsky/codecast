// The form shows what a trigger runs as: the definition by name, read-only as the definition makes it, and what comes off
// when the agent cannot hold the pin. A copy keeps the definition, an edit that leaves the cadence alone sends none, and
// a trigger whose definition the viewer cannot read shows no name of it.
import { afterEach, expect, test } from "bun:test";
import { _resetUndoStacks } from "@platform/engine";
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
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => {}} {...props} /></MemoryRouter>
    </ConvexProvider>,
  ));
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
    host, button, type,
    pickAgent: (id: string) => choose("Agent", id),
    pickRunsOn: (v: string) => choose("Runs on", v),
    agent: () => (host.querySelector('select[aria-label="Agent"]') as HTMLSelectElement).value,
    box: () => host.querySelector('input[type="checkbox"]') as HTMLInputElement | null,
    label: (name: string) => [...host.querySelectorAll("span")].find((s) => s.textContent?.trim().toLowerCase() === name.toLowerCase()),
    text: () => host.textContent ?? "",
    save: async () => { await act(async () => button("Save changes")!.click()); },
    row: () => (useInboxStore.getState() as any).agentTasks.tr1,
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

test("a trigger that runs as a definition shows it by name, and its read-only as the definition makes it", async () => {
  const f = await mount({ editTask: audit });
  expect(f.label("Runs as")).toBeTruthy();
  expect(f.text()).toContain("auditor");
  expect(f.box()!.checked).toBe(true);
  expect(f.box()!.disabled).toBe(true);
  expect(f.text()).toContain("read-only: set by the definition auditor");
  expect(f.agent()).toBe("claude"); // the agent the definition names
});

test("a trigger that names no agent shows the one its definition names, and saves nothing about it", async () => {
  const f = await mount({ editTask: { ...audit, definition: { name: "auditor", agent: "codex", mode: "apply" } } });
  expect(f.agent()).toBe("codex");
  await f.save();
  expect(dispatched.length === 0 || !("agent_type" in dispatched.at(-1)![1][1])).toBe(true);
});

test("a trigger with no definition shows none, and its own read-only box is the person's", async () => {
  const f = await mount({ editTask: { ...base, mode: "propose" } });
  expect(f.label("Runs as")).toBeUndefined();
  expect(f.box()!.checked).toBe(true);
  expect(f.box()!.disabled).toBe(false);
  expect(f.text()).not.toContain("set by the definition");
});

test("a definition that is gone is named and said to be gone, and the box shows the trigger's own mode", async () => {
  const f = await mount({ editTask: { ...audit, definition: undefined } });
  expect(f.text()).toContain("auditor");
  expect(f.text()).toContain("no longer exists");
  expect(f.box()!.checked).toBe(false);
});

test("a teammate whose trigger names a definition they cannot read sees no definition, no name and no limit", async () => {
  const f = await mount({ editTask: { ...audit, agent_definition: undefined, definition: undefined } }, "users_mate");
  expect(f.label("Runs as")).toBeUndefined();
  expect(f.text()).not.toContain("auditor");
});

test("a copy of a read-only audit keeps its definition, and a trigger that followed its definition's agent keeps following it", async () => {
  const sent = await created(await mount({ seedTask: audit }));
  expect(sent).toMatchObject({ agent_definition: "auditor" });
  expect(sent.agent_type).toBeUndefined();
  // a copy of a read-only original starts read-only, which codex cannot hold: the move to codex is tried on one that could write
  const moved = await mount({ seedTask: { ...audit, definition: { name: "auditor", agent: "claude", mode: "apply" } } });
  await moved.pickAgent("codex");
  expect(await created(moved)).toMatchObject({ agent_definition: "auditor", agent_type: "codex" });
  const own = await created(await mount({ seedTask: { ...audit, agent_type: "claude" } }));
  expect(own).toMatchObject({ agent_definition: "auditor", agent_type: "claude" });
  expect((await created(await mount({ seedTask: base }))).agent_definition).toBeUndefined();
});

test("switching a pinned copy to codex says what comes off at the choice, before the save", async () => {
  const f = await mount({ seedTask: { ...base, cc_account: "work" } });
  expect(f.text()).not.toContain("comes off");
  await f.pickAgent("codex");
  expect(f.text()).toContain("Codex runs on the machine's own login: account work comes off");
  const profile = await mount({ seedTask: { ...base, claude_profile: "claude-go" } });
  await profile.pickAgent("codex");
  expect(profile.text()).toContain("profile claude-go comes off");
  await profile.pickAgent("claude");
  expect(profile.text()).not.toContain("comes off");
  const sent = await created(await (async () => { const g = await mount({ seedTask: { ...base, cc_account: "work" } }); await g.pickAgent("codex"); return g; })());
  expect(sent.cc_account).toBeUndefined();
});

test("an edit that leaves the cadence alone sends none and keeps the next run, and an edit of it sends it", async () => {
  const before = base.run_at;
  const f = await mount({ editTask: base });
  await f.type(f.host.querySelector('input[placeholder^="Optional"]') as HTMLInputElement, "Renamed");
  await f.save();
  const [action, args] = dispatched.at(-1)!;
  expect(action).toBe("editTrigger");
  expect(args[1]).toEqual({ title: "Renamed" });
  expect(f.row().run_at).toBe(before);

  const g = await mount({ editTask: base });
  await g.type(g.host.querySelector('input[class*="font-mono"]') as HTMLInputElement, "2d");
  await g.save();
  const sent = dispatched.at(-1)![1][1];
  expect(sent).toMatchObject({ schedule_type: "recurring", interval_ms: 2 * 86_400_000 });
  expect(sent.run_at).toBeGreaterThan(Date.now() + 86_400_000);
});
