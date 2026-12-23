import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { dir, installSchedulerHarness, makeScheduler, spawnTask } from "./test-helpers/taskSchedulerHarness.js";
import * as fs from "node:fs";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import * as tmux from "./tmux.js";

// The frame's `Mode:` line is the mode the run has: a definition that is read-only makes the run so, and the run card
// on the transcript reads the line.
installSchedulerHarness();
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("framemode-"); });
const written = new Set<string>();
afterEach(() => {
  home.restore();
  for (const id of written) for (const ext of ["txt", "sh"]) fs.rmSync(`/tmp/codecast-task-${id.slice(-6)}.${ext}`, { force: true });
  written.clear();
});

async function frameOf(key: string, task: Record<string, unknown>, definition?: { mode?: string } | null) {
  const polled = { ...spawnTask(`task-${key}`, dir), ...task };
  written.add(`task-${key}`);
  const { scheduler } = makeScheduler([polled], { claimResult: () => JSON.parse(JSON.stringify({ ...polled, status: "running" })), definition: async () => definition ?? null });
  const hasTmux = spyOn(tmux, "hasTmux").mockReturnValue(true);
  const spawn = spyOn(spawnModule, "spawnAgentTmux").mockResolvedValue({ ok: false, reason: "probe" } as never);
  try { await scheduler.executeTask(polled); } finally { hasTmux.mockRestore(); spawn.mockRestore(); scheduler.stop(); }
  return fs.readFileSync(`/tmp/codecast-task-${`task-${key}`.slice(-6)}.txt`, "utf8");
}

describe("the Mode of a run's frame", () => {
  it("is propose when the definition the run follows is read-only, whatever the trigger's own mode says", async () => {
    expect(await frameOf("fm-ro", { mode: "apply", agent_definition: "auditor" }, { mode: "propose" })).toContain("Mode: propose");
  });
  it("is the trigger's own mode for a definition that applies, and for a trigger with none", async () => {
    expect(await frameOf("fm-ap", { mode: "apply", agent_definition: "auditor" }, { mode: "apply" })).toContain("Mode: apply");
    expect(await frameOf("fm-no", { mode: "propose" })).toContain("Mode: propose");
  });
});
