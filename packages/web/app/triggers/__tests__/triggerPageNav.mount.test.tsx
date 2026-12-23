// The trigger's own page keeps one form per trigger: going from one trigger to another shows no form, never saves what was typed for
// the first into the second, and a slow save of the first closes nothing of the second.
import { expect, mock, setDefaultTimeout, test } from "bun:test";
import * as K from "./undoKit";

const { world, act, st, useInboxStore, H, D } = K;
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route, useNavigate } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
mock.module("../../../components/AuthGuard", () => ({ AuthGuard: ({ children }: any) => children }));
mock.module("../../../components/DashboardLayout", () => ({ DashboardLayout: ({ children }: any) => children }));
const Page = (await import("../[id]/page")).default;
setDefaultTimeout(60_000);

async function twoTriggers() {
  const a = await world({ schedule_type: "recurring", interval_ms: D, run_at: Date.now() + 9 * H, title: "A trigger", short_id: "tr-1" });
  const row = await a.w.row(a.sid) as any;
  const bid = "j57" + "b".repeat(29);
  useInboxStore.setState({ agentTasks: { ...st().agentTasks, [bid]: { ...row, _id: bid, short_id: "tr-2", title: "B trigger", run_at: Date.now() + 5 * H } } } as any);
  let nav: (to: string) => void = () => {};
  const Nav = () => { nav = useNavigate(); return null; };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={offlineConvexClient()}>
      <MemoryRouter initialEntries={["/triggers/tr-1"]}><Nav /><Routes><Route path="triggers/:id" element={<Page />} /></Routes></MemoryRouter>
    </ConvexProvider>,
  ));
  await a.settle();
  const button = (name: string) => [...host.querySelectorAll("button")].find((x) => x.textContent?.trim() === name) as HTMLButtonElement | undefined;
  const title = () => host.querySelector('input[placeholder^="Optional"]') as HTMLInputElement | null;
  const type = (el: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const go = async (to: string) => { await act(async () => nav(to)); await a.settle(); };
  return { a, bid, host, button, title, type, go };
}

test("an unsaved edit of one trigger is not shown on, and not saved to, the next one, account pick included", async () => {
  const f = await twoTriggers();
  await act(async () => f.button("Edit")!.click());
  await f.type(f.title()!, "typed for A");
  const agent = f.host.querySelector('select[aria-label="Agent"]') as HTMLSelectElement;
  await act(async () => { agent.value = "codex"; agent.dispatchEvent(new Event("change", { bubbles: true })); });
  await f.go("/triggers/tr-2");
  expect(f.title()).toBeNull(); // no form is open on B
  expect(f.button("Save changes")).toBeUndefined();
  await act(async () => f.button("Edit")!.click());
  expect(f.title()!.value).toBe("B trigger"); // B's own form starts from B
  await act(async () => f.button("Save changes")!.click());
  await f.a.settle();
  expect(st().agentTasks[f.bid]).toMatchObject({ title: "B trigger", agent_type: "claude" });
  expect(JSON.stringify(f.a.calls)).not.toMatch(/typed for A|codex/); // nothing typed for A was sent
});

test("a slow save of one trigger that answers while the next one's form is open closes nothing of the next", async () => {
  const f = await twoTriggers();
  await act(async () => f.button("Edit")!.click());
  await f.type(f.title()!, "typed for A");
  f.a.goOffline();
  await act(async () => f.button("Save changes")!.click());
  await f.go("/triggers/tr-2");
  await act(async () => f.button("Edit")!.click());
  expect(f.title()).not.toBeNull();
  await f.a.goOnline();
  await f.a.settle();
  expect(f.title()).not.toBeNull(); // B's form is still open
});
