// A copy of a teammate's pinned trigger says it starts with no pin, and stops saying so once a pin is picked. One machine
// reports a saved account here, so there is a pin to pick on a copy that holds none.
import { expect, mock, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const realSettings = { ...(await import("../../hooks/useSyncSettings")) };
mock.module("../../hooks/useSyncSettings", () => ({ ...realSettings, useSettingsData: () => ({ data: { devices: [{ device_id: "d1", label: "mac", profiles: [{ name: "work" }] }] } }) }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { TriggerForm } = await import("./page");

const convex = offlineConvexClient();
const theirs = { _id: "tr1", short_id: "tr-1", user_id: "users_other", title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "claude", pinned: true, mode: "apply", project_path: "/repo" };

test("a copy of a teammate's pinned trigger stops saying it starts with no pin once a pin is picked", async () => {
  useInboxStore.setState({ currentUser: { _id: "users_samvit" } } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => {}} seedTask={theirs} /></MemoryRouter>
    </ConvexProvider>,
  ));
  const select = host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement;
  expect([...select.options].map((o) => o.value)).toContain("account:work");
  expect(host.textContent).toContain("Starts with no pin");
  await act(async () => { select.value = "account:work"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select.value).toBe("account:work");
  expect(host.textContent).not.toContain("Starts with no pin");
  await act(async () => root.unmount());
  host.remove();
});
