// The choices the trigger form offers: derived from the registry and the support table, the union of what the viewer's
// own machines report, and never a name from a team pool.
import { expect, test } from "bun:test";
import { pinChoices, triggerAgentOptions, agentTakesPin, type PinMachine } from "../triggerPicks";
import { pinFieldsForSave } from "../../app/triggers/triggerFormCheck";
import { triggerRowAgent } from "../triggerRowAgent";

const report = (ids: string[], can_launch = true) => ({ hash: "h", collected_at: 1, can_launch, profiles: ids.map((id) => ({ id, models: [] })) });
const machine = (id: string, ids: string[], extra: Partial<PinMachine> = {}): PinMachine => ({ device_id: id, label: id, claude_profiles: report(ids), ...extra });

test("the agents are the table's, and only claude takes a pin", () => {
  expect(triggerAgentOptions().map((o) => o.id)).toContain("claude");
  expect(agentTakesPin("claude")).toBe(true);
  for (const id of triggerAgentOptions().map((o) => o.id).filter((id) => id !== "claude")) expect(agentTakesPin(id)).toBe(false);
});

test("accounts and profiles are the union of the machines, each with the machines that lack it, and a pool copy is left out", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }, { name: "home" }, { name: "pooled", pool_share_id: "s" }] },
      { device_id: "b", label: "Server", profiles: [{ name: "work" }] },
    ],
    machines: [machine("a", ["go", "kimi"], { display_name: "Studio" }), machine("b", ["go"]), machine("c", [], { claude_profiles: report(["hidden"], false) })],
    held: {},
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["home", ["Server"]], ["work", []]]);
  expect(out.profiles.map((c) => [c.name, c.missingOn])).toEqual([["go", []], ["kimi", ["b"]]]);
});

test("two machines that carry one label are two machines, and each one that lacks a name is named", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }] },
      { device_id: "b", label: "Mac", profiles: [{ name: "other" }] },
    ],
    machines: [],
    held: {},
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["other", ["Mac"]], ["work", ["Mac"]]]);
  const both = pinChoices({ accounts: [{ device_id: "a", label: "Mac", profiles: [{ name: "x" }] }, { device_id: "b", label: "Mac", profiles: [{ name: "y" }] }], machines: [], held: {} });
  expect(both.accounts.map((c) => [c.name, c.missingOn])).toEqual([["x", ["Mac"]], ["y", ["Mac"]]]);
});

test("a pin the trigger holds stays a choice when no machine reports it, and is marked", () => {
  const out = pinChoices({ accounts: [], machines: [], held: { cc_account: "old" } });
  expect(out.accounts).toEqual([{ name: "old", label: "old", missingOn: [], reported: false }]);
  expect(out.profiles).toEqual([]);
});

test("a save names a pin only when it moved, takes one off with an empty string, and a new trigger names the one it has", () => {
  expect(pinFieldsForSave({ cc_account: "w" }, { cc_account: "w" }, true)).toEqual({});
  expect(pinFieldsForSave({ cc_account: "w" }, { claude_profile: "p" }, true)).toEqual({ cc_account: "", claude_profile: "p" });
  expect(pinFieldsForSave({ cc_account: "w" }, {}, true)).toEqual({ cc_account: "" });
  expect(pinFieldsForSave({}, {}, true)).toEqual({});
  expect(pinFieldsForSave({}, { cc_account: "w" }, false)).toEqual({ cc_account: "w" });
});

test("a list row names the agent when it is not claude and the pin whole, and a teammate's only that it is pinned", () => {
  expect(triggerRowAgent({})).toBeUndefined();
  expect(triggerRowAgent({ agent_type: "claude_code" })).toBeUndefined();
  expect(triggerRowAgent({ agent_type: "codex" })).toBe("codex");
  expect(triggerRowAgent({ cc_account: "work" })).toBe("account work");
  const long = "a".repeat(40);
  expect(triggerRowAgent({ claude_profile: "p".repeat(64) })).toBe(`profile ${"p".repeat(64)}`);
  expect(triggerRowAgent({ cc_account: long })).toBe(`account ${long}`);
  expect(triggerRowAgent({ pinned: true })).toBe("Pinned by its owner");
  expect(triggerRowAgent({ agent_type: "codecast" })).toBeUndefined();
});

test("a pooled account the trigger holds is on the machine that carries it, and a machine with no accounts lacks none", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "shared", pool_share_id: "s" }] },
      { device_id: "b", label: "Srv", profiles: [{ name: "work" }] },
      { device_id: "c", label: "Old", profiles: [] },
    ],
    machines: [],
    held: { cc_account: "shared" },
  });
  const shared = out.accounts.find((c) => c.name === "shared")!;
  expect(shared.reported).toBe(true);
  expect(shared.missingOn).toEqual(["Srv"]);
  expect(out.accounts.find((c) => c.name === "work")!.missingOn).toEqual(["Mac"]);
});
