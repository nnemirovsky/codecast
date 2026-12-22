// A trigger's list row says which agent runs it and who pays: the pin whole with its full text on hover, only that it is
// pinned on a trigger someone else owns, and nothing on a plain claude trigger.
import { expect, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { TriggerRowItem } = await import("../TriggerRow");

const convex = offlineConvexClient();

const NOW = Date.now();
const task = { _id: "tr1", short_id: "tr-1", title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", run_at: NOW + 60_000, run_count: 0, created_at: NOW, updated_at: NOW, agent_type: "claude", mode: "apply" };

async function render(over: Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerRowItem row={{ task: { ...task, ...over }, unread: false } as any} variant="page" onOpen={() => {}} /></MemoryRouter>
    </ConvexProvider>,
  ));
  const line = host.querySelector("[data-trigger-runs-on]") as HTMLElement | null;
  return { line, text: line?.textContent ?? null, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

test("a row shows the account or profile it is pinned to whole, in a place that truncates a long name with the text on hover", async () => {
  const account = await render({ cc_account: "work" });
  expect(account.text).toBe("account work");
  expect(account.line!.className).toContain("truncate");
  expect(account.line!.className).toContain("max-w-[45%]");
  expect(account.line!.className).toContain("shrink-0");
  await account.unmount();
  const long = "p".repeat(64);
  const profile = await render({ claude_profile: long, agent_type: "claude" });
  expect(profile.text).toBe(`profile ${long}`);
  await profile.unmount();
});

test("a row names an agent that is not claude, and a teammate's pin only as pinned", async () => {
  const codex = await render({ agent_type: "opencode" });
  expect(codex.text).toBe("opencode");
  await codex.unmount();
  const mate = await render({ pinned: true });
  expect(mate.text).toBe("Pinned by its owner");
  expect(mate.text).not.toContain("work");
  await mate.unmount();
});

test("a plain claude trigger on the machine's own login says nothing", async () => {
  const plain = await render({});
  expect(plain.line).toBeNull();
  await plain.unmount();
});
