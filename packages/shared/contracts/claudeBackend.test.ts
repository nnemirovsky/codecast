import { describe, expect, it } from "bun:test";
import { AGENT_CLIENTS } from "./agentClients";
import { agentBackendOf, asAgentBackends, noTerminalAgents, noTerminalRows } from "./claudeBackend";

describe("the agents that run without a terminal", () => {
  it("has a row for each agent whose executionTransports name one, Claude first", () => {
    expect(noTerminalAgents()).toEqual([
      { agent: "claude", transport: "sdk", label: "Claude" },
      { agent: "opencode", transport: "server", label: "OpenCode" },
    ]);
  });

  it("gives an agent a row only through its executionTransports", () => {
    for (const { agent, transport } of noTerminalAgents()) expect(AGENT_CLIENTS[agent].executionTransports).toContain(transport);
    for (const agent of ["codex", "cursor", "gemini", "pi", "grok", "muse", "antigravity"] as const) {
      expect(noTerminalAgents().some((row) => row.agent === agent)).toBe(false);
    }
  });
});

describe("what each agent was set to", () => {
  it("keeps Claude's value where it always was and reads the others from the map", () => {
    const settings = { claude_backend: "sdk", agent_backends: { opencode: "sdk" } };
    expect(agentBackendOf("claude", settings)).toBe("sdk");
    expect(agentBackendOf("opencode", settings)).toBe("sdk");
  });

  it("reads an agent nobody chose for as unset, whatever another agent chose", () => {
    expect(agentBackendOf("opencode", { claude_backend: "sdk" })).toBeUndefined();
    expect(agentBackendOf("claude", { agent_backends: { opencode: "sdk" } })).toBeUndefined();
  });

  it("drops what is not a row or not a value, and never throws", () => {
    expect(asAgentBackends({ opencode: "sdk", pi: "sdk", claude: "tmux", cursor: "x" })).toEqual({ opencode: "sdk" });
    for (const bad of [null, undefined, "sdk", 3, [], ["sdk"]]) expect(asAgentBackends(bad)).toEqual({});
  });
});

describe("the Settings rows", () => {
  it("shows each agent's own value, and the default for one nobody chose for", () => {
    expect(noTerminalRows({ claude_backend: "sdk" })).toEqual([
      { agent: "claude", label: "Claude", value: "sdk" },
      { agent: "opencode", label: "OpenCode", value: "tmux" },
    ]);
    expect(noTerminalRows({ agent_backends: { opencode: "sdk" } }).map((r) => r.value)).toEqual(["tmux", "sdk"]);
  });
});
