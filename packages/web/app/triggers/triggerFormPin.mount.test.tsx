// A copy of a pinned trigger shows the pin it will carry (the server takes it off the original), and only while the
// copy is on an agent that can take one. The form never lets a person type an account.
import { expect, test } from "bun:test";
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
const pinned = { _id: "tr1", short_id: "tr-1", user_id: "users_samvit", title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "claude", cc_account: "work", mode: "apply", project_path: "/repo" };

async function mount(props: Record<string, unknown>) {
  useInboxStore.setState({ currentUser: { _id: "users_samvit" } } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => {}} {...props} /></MemoryRouter>
    </ConvexProvider>,
  ));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}
const runsOn = (host: HTMLElement) => (host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement | null)?.value ?? null;
const pickAgent = (host: HTMLElement, id: string) => act(async () => {
  const el = host.querySelector('select[aria-label="Agent"]') as HTMLSelectElement;
  el.value = id;
  el.dispatchEvent(new Event("change", { bubbles: true }));
});

test("a copy of my trigger starts on its pin, and drops it with the agent that cannot take it", async () => {
  const f = await mount({ seedTask: pinned });
  expect(runsOn(f.host)).toBe("account:work");
  await pickAgent(f.host, "codex");
  expect(runsOn(f.host)).toBeNull();
  await pickAgent(f.host, "claude");
  expect(runsOn(f.host)).toBe("account:work");
  await f.unmount();
});

test("a copy of a teammate's pinned trigger starts with no pin and says so", async () => {
  const f = await mount({ seedTask: { ...pinned, user_id: "users_other", cc_account: undefined, pinned: true } });
  expect(runsOn(f.host)).toBe("");
  expect(f.host.textContent).toContain("Starts with no pin: the original's belongs to its owner");
  expect(f.host.textContent).not.toContain("work");
  await f.unmount();
});

test("a copy of a teammate's pinned trigger stops saying it starts with no pin once a pin is picked", async () => {
  const f = await mount({ seedTask: { ...pinned, user_id: "users_other", cc_account: undefined, pinned: true } });
  const select = f.host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement;
  const option = [...select.options].find((o) => o.value.startsWith("account:") || o.value.startsWith("profile:"));
  if (option) {
    await act(async () => { select.value = option.value; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(f.host.textContent).not.toContain("Starts with no pin");
  }
  await f.unmount();
});

test("a new trigger starts on the machine's own login, and an edit starts on the pin it carries", async () => {
  const fresh = await mount({});
  expect(runsOn(fresh.host)).toBe("");
  await fresh.unmount();
  const edit = await mount({ editTask: pinned });
  expect(runsOn(edit.host)).toBe("account:work");
  await edit.unmount();
});

async function submitted(props: Record<string, unknown>, agent?: string, runsOnValue?: string) {
  const sent: any[] = [];
  const real = convex.mutation.bind(convex);
  (convex as any).mutation = async (_ref: unknown, args: any) => { sent.push(args); return { task_id: "new", short_id: "tr-9" }; };
  try {
    const f = await mount(props);
    if (agent) await pickAgent(f.host, agent);
    if (runsOnValue !== undefined) await act(async () => {
      const el = f.host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement;
      el.value = runsOnValue;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => ([...f.host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Set trigger") as HTMLButtonElement).click());
    const confirm = [...document.body.querySelectorAll("button")].find((b) => /^(Set trigger|Confirm|Start|Arm)/.test(b.textContent?.trim() ?? "") && !f.host.contains(b));
    await act(async () => (confirm as HTMLButtonElement).click());
    await f.unmount();
  } finally {
    (convex as any).mutation = real;
  }
  return sent;
}

test("a copy of my pinned trigger names the pin itself, one that dropped it names none, and a teammate's names none", async () => {
  expect((await submitted({ seedTask: pinned }))[0]).toMatchObject({ cc_account: "work", agent_type: "claude" });
  expect((await submitted({ seedTask: pinned }))[0].copy_pins_from).toBeUndefined();
  const dropped = (await submitted({ seedTask: pinned }, "codex"))[0];
  expect([dropped.agent_type, dropped.cc_account, dropped.claude_profile]).toEqual(["codex", undefined, undefined]);
  const mate = (await submitted({ seedTask: { ...pinned, user_id: "users_other", cc_account: undefined, pinned: true } }))[0];
  expect([mate.cc_account, mate.claude_profile, mate.copy_pins_from]).toEqual([undefined, undefined, undefined]);
});

test("a copy whose pin the person took off carries no account: the pin decides who pays", async () => {
  const sent = (await submitted({ seedTask: pinned }, undefined, ""))[0];
  expect(sent).toMatchObject({ agent_type: "claude" });
  expect([sent.copy_pins_from, sent.cc_account, sent.claude_profile]).toEqual([undefined, undefined, undefined]);
});
