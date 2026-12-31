// Starting an OpenCode session without a terminal, from start_session: who is chosen, what falls back to the terminal
// and says why, and that nothing is left behind when it does. The server is the fake `opencode` as a real process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPidAlive } from "../pidAlive.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { OpencodeApi } from "./api.js";
import { servePaths, serveKey } from "./paths.js";
import { acquireLease, ensureServer, liveLeases } from "./serverProcess.js";
import { readRecord } from "./serverRecord.js";
import { chooseOpencodeBackend, tryStartOpencode, type StartOpencodeInput } from "./start.js";
import { fakeOpencode } from "./testing/shim.js";

let dir: string;
let fake: ReturnType<typeof fakeOpencode>;
const saved = process.env.CODECAST_OPENCODE_SERVE_DIR;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-start-"));
  process.env.CODECAST_OPENCODE_SERVE_DIR = dir;
});
afterEach(() => {
  for (const key of ["machine", serveKey("alpha"), serveKey("beta")]) {
    const rec = readRecord(servePaths(key, dir));
    if (rec) try { process.kill(rec.pid, "SIGKILL"); } catch {}
  }
  if (saved === undefined) delete process.env.CODECAST_OPENCODE_SERVE_DIR; else process.env.CODECAST_OPENCODE_SERVE_DIR = saved;
  fake?.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

function harness(over: Partial<StartOpencodeInput> = {}, version = "2.5.1") {
  fake = fakeOpencode(version);
  const specs: SdkLaunchSpec[] = [];
  const told: string[] = [];
  const bound: string[] = [];
  const stopped: Array<{ conversation: string; forget: boolean }> = [];
  const hooks: string[] = [];
  let hostFails: Error | null = null;
  const input: StartOpencodeInput = {
    backend: { start: async (_c: string, spec: SdkLaunchSpec) => {
      if (hostFails) throw hostFails;
      specs.push(spec);
      // What the host does on its way up: take its own lease on the server.
      acquireLease(serveKey(spec.opencodeProfile?.id), spec.sessionId, { dir });
      return undefined as never;
    }, stop: async (conversation: string, o: { forget: boolean }) => { stopped.push({ conversation, forget: o.forget }); return true; } },
    hooks: { releaseClaims: () => hooks.push("claims"), touch: () => hooks.push("touch") },
    conversationId: "conv1abcdefgh",
    cwd: dir,
    binary: fake.binary,
    binaryArgs: ["-m", "anthropic/claude-x", "--auto"],
    env: { SOME: "value" },
    requested: "sdk",
    config: undefined,
    told: async (_c, text) => { told.push(text); },
    bind: async (_c, sessionId) => { bound.push(sessionId); },
    log: () => {},
    processEnv: { PATH: process.env.PATH },
    ...over,
  };
  return { input, specs, told, bound, stopped, hooks, failHost: (e: Error) => { hostFails = e; } };
}

describe("who runs without a terminal", () => {
  test("the start's own word wins, then the machine's environment, then the account's setting, then the terminal", () => {
    expect(chooseOpencodeBackend("sdk", {}, undefined)).toBe("sdk");
    expect(chooseOpencodeBackend("tmux", { CODECAST_OPENCODE_BACKEND: "sdk" }, { agent_backends: { opencode: "sdk" } })).toBe("tmux");
    expect(chooseOpencodeBackend(undefined, { CODECAST_OPENCODE_BACKEND: "sdk" }, undefined)).toBe("sdk");
    expect(chooseOpencodeBackend(undefined, {}, { agent_backends: { opencode: "sdk" } })).toBe("sdk");
    expect(chooseOpencodeBackend(undefined, {}, undefined)).toBe("tmux");
    expect(chooseOpencodeBackend(undefined, {}, { agent_backends: { claude: "sdk" } })).toBe("tmux");
  });

  test("by default nothing starts without a terminal, and no server is made", async () => {
    const h = harness({ requested: undefined });
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(h.specs).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("starting", () => {
  test("creates the session on the profile's server and hands it to a host, with the terminal's own model and permissions", async () => {
    const h = harness();
    const started = await tryStartOpencode(h.input);
    const id = started!.sdk_session as string;
    expect(started).toEqual({ sdk_session: id, agent_type: "opencode", project_path: dir });
    expect(id).toMatch(/^ses_/);
    expect(h.bound).toEqual([id!]);
    expect(h.hooks).toEqual(["claims", "touch"]);
    expect(h.specs).toHaveLength(1);
    expect(h.specs[0]).toMatchObject({ agent: "opencode", sessionId: id, resume: true, cwd: dir, args: ["-m", "anthropic/claude-x", "--auto"], conversationId: "conv1abcdefgh" });
    const rec = readRecord(servePaths("machine", dir))!;
    expect(isPidAlive(rec.pid)).toBe(true);
    // The session is there for the host to take up, and the start's own temporary lease is gone: only the host's remains.
    expect(liveLeases("machine", { dir })).toEqual([id!]);
  });

  test("a profile's session runs on that profile's server, named in the spec", async () => {
    const a = harness({ profile: { id: "alpha" } });
    const idA = (await tryStartOpencode(a.input))!.sdk_session as string;
    const b = harness({ profile: { id: "beta", model: "x/y" }, conversationId: "conv2abcdefgh" });
    const idB = (await tryStartOpencode(b.input))!.sdk_session as string;
    expect(a.specs[0]!.opencodeProfile).toEqual({ id: "alpha" });
    expect(b.specs[0]!.opencodeProfile).toEqual({ id: "beta", model: "x/y" });
    const ra = readRecord(servePaths(serveKey("alpha"), dir))!;
    const rb = readRecord(servePaths(serveKey("beta"), dir))!;
    expect(ra.pid).not.toBe(rb.pid);
    expect(liveLeases(serveKey("alpha"), { dir })).toEqual([idA!]);
    expect(liveLeases(serveKey("beta"), { dir })).toEqual([idB!]);
  });
});

describe("falling back to the terminal before anything was sent", () => {
  test("OpenCode 1.x runs in the terminal, and the person is told why", async () => {
    const h = harness({}, "1.18.3");
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(h.told).toEqual(["No terminal needs OpenCode 2 or newer, and this OpenCode is version 1. The session runs in the terminal."]);
    expect(h.hooks).toEqual([]);
    expect(h.specs).toEqual([]);
    // No server was started for it.
    expect(fs.existsSync(servePaths("machine", dir).record)).toBe(false);
  });

  test("a host that does not come up leaves no session and no server behind, and says so", async () => {
    const h = harness();
    h.failHost(new Error("the host did not start"));
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(h.told[0]).toContain("so it runs in the terminal");
    expect(h.told[0]).toContain("the host did not start");
    expect(h.bound).toEqual([]);
    // The server it started for this session is stopped with its last lease.
    expect(fs.existsSync(servePaths("machine", dir).record)).toBe(false);
  });

  test("a server that cannot start is the terminal's start too", async () => {
    const h = harness({ binary: path.join(dir, "no-such-opencode") });
    const started = await tryStartOpencode(h.input);
    expect(started).toBeNull();
    expect(h.told.length).toBe(1);
  });

  test("the half-made session is removed from a server that stays up for another session", async () => {
    const h = harness();
    // Another session keeps the server running through the failed start.
    const other = await ensureServer({ key: "machine", binary: fake.binary, cwd: dir, env: { PATH: process.env.PATH }, dir, noLaunchd: true, lease: { id: "other" } });
    let made = "";
    h.input.backend = { start: async (_c: string, spec: SdkLaunchSpec) => { made = spec.sessionId; throw new Error("boom"); }, stop: async () => true } as never;
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(made).toMatch(/^ses_/);
    expect(h.told[0]).toContain("boom");
    expect(await new OpencodeApi({ baseUrl: other.baseUrl, auth: other.auth }).getSession(made)).toBeNull();
    expect(isPidAlive(other.record.pid)).toBe(true);
  });

  test("a binding that fails after the host started takes the host down with it, before the session is deleted", async () => {
    const h = harness();
    const events: string[] = [];
    h.input.backend = {
      start: async (_c: string, spec: SdkLaunchSpec) => { acquireLease("machine", spec.sessionId, { dir }); events.push("started"); },
      stop: async (_c: string, o: { forget: boolean }) => { events.push(`stopped forget=${o.forget}`); return true; },
    } as never;
    h.input.bind = async () => { throw new Error("could not bind"); };
    const other = await ensureServer({ key: "machine", binary: fake.binary, cwd: dir, env: { PATH: process.env.PATH }, dir, noLaunchd: true, lease: { id: "other" } });
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(events).toEqual(["started", "stopped forget=true"]);
    expect(h.told[0]).toContain("could not bind");
    const api = new OpencodeApi({ baseUrl: other.baseUrl, auth: other.auth });
    expect((await api.active()).size).toBe(0);
  });

  test("a start that names an agent definition runs in the terminal, and says why", async () => {
    const h = harness({ definition: { name: "reviewer" } });
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(h.told).toEqual(['This session starts from the agent definition "reviewer", which OpenCode\'s server does not apply, so it runs in the terminal.']);
    expect(h.specs).toEqual([]);
    expect(fs.existsSync(servePaths("machine", dir).record)).toBe(false);
  });

  test("a session without memory runs in the terminal, and says why", async () => {
    const h = harness();
    h.input.env = { ...h.input.env, CODECAST_NO_MEMORY: "1" };
    expect(await tryStartOpencode(h.input)).toBeNull();
    expect(h.told).toEqual(["This session runs without memory, which OpenCode's shared server cannot do for one session, so it runs in the terminal."]);
    expect(h.specs).toEqual([]);
    expect(fs.existsSync(servePaths("machine", dir).record)).toBe(false);
  });

  test("a start stopped before it opened is not started in the terminal either", async () => {
    const h = harness();
    const hold = await import("../accountStartHold.js");
    h.input.hooks = { releaseClaims: () => { throw new Error("stopped before it opened"); } };
    await expect(tryStartOpencode(h.input)).rejects.toThrow("stopped before it opened");
    expect(h.specs).toEqual([]);
    expect(typeof hold.requireNotStopped).toBe("function");
  });
});

describe("what the session's own launch would have set", () => {
  test("its worktree's ports, resource index, conversation and launch token ride the spec, and the worktree goes back in the answer", async () => {
    const h = harness({ env: { CODECAST_CONVERSATION_ID: "conv1abcdefgh" }, worktree: { worktreeName: "wt", worktreeBranch: "b", worktreePath: dir, portIndex: 3 } });
    const started = await tryStartOpencode(h.input);
    expect(started).toMatchObject({ worktree_name: "wt", worktree_branch: "b", worktree_path: dir, port_index: 3 });
    const env = h.specs[0]!.env;
    expect(env.AGENT_RESOURCE_INDEX).toBe("3");
    expect(env.CODECAST_CONVERSATION_ID).toBe("conv1abcdefgh");
    expect(env.CODECAST_LAUNCH_TOKEN).toMatch(/^[a-f0-9]{24}$/);
  });

  test("the session id is minted here and is the one on the server, so a lost answer can be cleaned up", async () => {
    const h = harness();
    const started = await tryStartOpencode(h.input);
    const rec = readRecord(servePaths("machine", dir))!;
    const key = fs.readFileSync(servePaths("machine", dir).password, "utf-8").trim();
    const api = new OpencodeApi({ baseUrl: `http://127.0.0.1:${rec.port}`, auth: `Basic ${Buffer.from(`opencode:${key}`).toString("base64")}` });
    expect((await api.getSession(started!.sdk_session as string))?.id).toBe(started!.sdk_session as string);
    expect(h.specs[0]!.sessionId).toBe(started!.sdk_session as string);
  });
});
