import { expect, test } from "bun:test";
import { triggerRowAgent } from "../triggerRowAgent";

test("a list row names the agent a trigger runs on when it is not claude, the definition's when the trigger names none", () => {
  expect(triggerRowAgent({ agent_type: "codex" })).toBe("codex");
  expect(triggerRowAgent({ definition: { agent: "opencode" } })).toBe("opencode");
  expect(triggerRowAgent({ agent_type: "claude", definition: { agent: "opencode" } })).toBeUndefined();
  expect(triggerRowAgent({})).toBeUndefined();
});

test("a pin is named whole and a teammate's only says it is pinned", () => {
  expect(triggerRowAgent({ agent_type: "codex", cc_account: "work" })).toBe("codex \u00b7 account work");
  expect(triggerRowAgent({ pinned: true })).toBe("Pinned by its owner");
});
