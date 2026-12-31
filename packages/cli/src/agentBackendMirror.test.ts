import { describe, expect, it } from "bun:test";
import { mirrorBackendSettings } from "./agentBackendMirror.js";
import type { Config } from "./config/types.js";

function harness(stored: Config, running: Config | null = { ...stored }) {
  const patches: Partial<Config>[] = [];
  const lines: string[] = [];
  let file = stored;
  const deps = {
    readConfig: () => file,
    patchConfig: (patch: Partial<Config>) => { patches.push(patch); file = { ...file, ...patch }; },
    active: () => running,
    log: (line: string) => lines.push(line),
  };
  return { deps, patches, lines, running, file: () => file };
}

describe("mirroring the sessions-run-in settings into the daemon", () => {
  it("keeps what a person set for Claude before there was a row for each agent", () => {
    const h = harness({ claude_backend: "sdk" } as Config);
    mirrorBackendSettings({ claude_backend: "sdk", agent_backends: {} }, h.deps);
    expect(h.patches).toEqual([{ agent_backends: {} }].filter((p) => JSON.stringify(h.file().agent_backends ?? {}) !== "{}"));
    expect(h.file().claude_backend).toBe("sdk");
    expect(h.running?.claude_backend).toBe("sdk");
  });

  it("takes each agent's own value and leaves Claude's alone", () => {
    const h = harness({ claude_backend: "tmux" } as Config);
    mirrorBackendSettings({ claude_backend: "tmux", agent_backends: { opencode: "sdk" } }, h.deps);
    expect(h.file().agent_backends).toEqual({ opencode: "sdk" });
    expect(h.running?.agent_backends).toEqual({ opencode: "sdk" });
    expect(h.file().claude_backend).toBe("tmux");
  });

  it("clears a value the account no longer holds, and ignores a name that has no row", () => {
    const h = harness({ agent_backends: { opencode: "sdk" } } as Config);
    mirrorBackendSettings({ agent_backends: { pi: "sdk" } }, h.deps);
    expect(h.file().agent_backends).toEqual({});
    expect(h.running?.agent_backends).toEqual({});
  });

  it("clears Claude's value on null and writes nothing when the server sends neither field", () => {
    const h = harness({ claude_backend: "sdk", agent_backends: { opencode: "sdk" } } as Config);
    mirrorBackendSettings({}, h.deps);
    expect(h.patches).toEqual([]);
    mirrorBackendSettings({ claude_backend: null }, h.deps);
    expect(h.file().claude_backend).toBeUndefined();
    expect(h.file().agent_backends).toEqual({ opencode: "sdk" });
  });

  it("writes nothing when the file and the daemon already agree", () => {
    const h = harness({ claude_backend: "sdk", agent_backends: { opencode: "sdk" } } as Config);
    mirrorBackendSettings({ claude_backend: "sdk", agent_backends: { opencode: "sdk" } }, h.deps);
    expect(h.patches).toEqual([]);
    expect(h.lines).toEqual([]);
  });
});
