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

test("a trigger that names no agent is the agent its definition names, in the filter and the list of agents", () => {
  const followed = { schedule_type: "once", definition: { name: "d", agent: "codex", mode: "apply" } };
  expect(matchesFilters(followed, only("codex"))).toBe(true);
  expect(matchesFilters(followed, only("claude"))).toBe(false);
  expect(agentsPresent([followed, { agent_type: "claude" }])).toEqual(["claude", "codex"]);
});

test("the read-only filter follows what the run can do: the definition's mode, and a session's lack of any fence", () => {
  const mode = (m: string) => ({ ...EMPTY_FILTERS, mode: m });
  const audit = { schedule_type: "once", mode: "apply", definition: { name: "d", mode: "propose" } };
  expect(matchesFilters(audit, mode("propose"))).toBe(true);
  expect(matchesFilters(audit, mode("apply"))).toBe(false);
  expect(matchesFilters({ ...audit, originating_conversation_id: "c" }, mode("apply"))).toBe(true);
});
