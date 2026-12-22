import { expect, test } from "bun:test";
import { EMPTY_FILTERS, agentsPresent, matchesFilters } from "./triggerFilters";

const only = (agent: string) => ({ ...EMPTY_FILTERS, agent });

test("the agent filter matches any local client by its name", () => {
  expect(matchesFilters({ agent_type: "opencode", schedule_type: "once" }, only("opencode"))).toBe(true);
  expect(matchesFilters({ agent_type: "opencode", schedule_type: "once" }, only("claude"))).toBe(false);
  expect(matchesFilters({ agent_type: "codex", schedule_type: "once" }, only("codex"))).toBe(true);
});

test("an unset or aliased claude trigger is a claude trigger", () => {
  expect(matchesFilters({ schedule_type: "once" }, only("claude"))).toBe(true);
  expect(matchesFilters({ agent_type: "claude_code", schedule_type: "once" }, only("claude"))).toBe(true);
});

test("the agent filter lists every agent the triggers run, claude included, and none that no trigger runs", () => {
  expect(agentsPresent([{ agent_type: "codex" }, { agent_type: "opencode" }, { agent_type: "codex" }, {}, { agent_type: "codecast" }])).toEqual(["claude", "codex", "opencode"]);
  expect(agentsPresent([{ agent_type: "codex" }])).toEqual(["codex"]);
  expect(agentsPresent(undefined)).toEqual([]);
});
