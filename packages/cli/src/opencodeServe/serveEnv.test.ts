// What a server starts with and what a session's shell runs in. The server is the fake `opencode` as a real process,
// which writes down the environment it was given. Nothing here holds a real key: the values are fixture words.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPidAlive } from "../pidAlive.js";
import { serveEnvFor } from "./hostSession.js";
import { serveKey, servePaths } from "./paths.js";
import { ensureServer } from "./serverProcess.js";
import { readRecord } from "./serverRecord.js";
import { PASSWORD_VARS, sessionEnvironment } from "./sessionEnv.js";
import { fakeOpencode } from "./testing/shim.js";

let dir: string;
let fake: ReturnType<typeof fakeOpencode>;
const savedDir = process.env.CODECAST_DIR;
const started: number[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-env-"));
  fake = fakeOpencode();
  process.env.CODECAST_DIR = path.join(dir, "codecast");
  fs.mkdirSync(process.env.CODECAST_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.CODECAST_DIR, "provider-keys.json"), JSON.stringify({ groq: "fixture-groq-value", deepseek: "fixture-deepseek-value" }), { mode: 0o600 });
});
afterEach(() => {
  for (const pid of started.splice(0)) try { process.kill(pid, "SIGKILL"); } catch {}
  if (savedDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = savedDir;
  fake.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

// What a host process carries: the machine's own variables, and everything one of its sessions was launched with.
const hostEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: process.env.HOME,
  CODECAST_LAUNCH_TOKEN: "0123456789abcdef01234567", CODECAST_CONVERSATION_ID: "conv-of-another-session", CODECAST_CLOUD: "1",
  AGENT_RESOURCE_INDEX: "7", PORT_WEB: "4107", CODECAST_PORT_WEB: "4107", CODECAST_WORKTREE_PATH: "/wt/other", CODECAST_STABLE_MODE: "solo", CODECAST_NO_MEMORY: "1",
  OPENCODE_PASSWORD: "login-shell-password", OPENCODE_SERVER_PASSWORD: "legacy-password", ALPHA_ONLY: "alpha-only-value",
});

const startWith = async (key: string, profileId: string | undefined, name: string) => {
  const out = path.join(dir, `${name}.env.out`);
  const env = { ...(await serveEnvFor(profileId, hostEnv())), FAKE_OPENCODE_ENV_OUT: out };
  const h = await ensureServer({ key, binary: fake.binary, cwd: dir, env, dir, noLaunchd: true, startTimeoutMs: 30_000 });
  started.push(h.record.pid);
  const seen = JSON.parse(fs.readFileSync(out, "utf-8")) as Record<string, string>
  return { h, seen };
};

describe("the machine's server", () => {
  test("starts with the machine's managed provider keys, which a terminal session without a profile has too", async () => {
    const { seen } = await startWith("machine", undefined, "machine");
    expect(seen.GROQ_API_KEY).toBe("fixture-groq-value");
    expect(seen.DEEPSEEK_API_KEY).toBe("fixture-deepseek-value");
  });

  test("the keys are in no argument, record, log or file but the server's own environment", async () => {
    const { h } = await startWith("machine", undefined, "machine");
    const paths = servePaths("machine", dir);
    for (const file of [paths.record, paths.log, paths.password]) expect(fs.readFileSync(file, "utf-8")).not.toContain("fixture-groq-value");
    const ps = Bun.spawnSync(["ps", "-o", "args=", "-p", String(h.record.pid)]).stdout.toString();
    expect(ps).not.toContain("fixture-groq-value");
  });

  test("starts with none of another session's variables, though the host that restarts it holds them, and keeps the machine's own", async () => {
    const { seen } = await startWith("machine", undefined, "machine");
    for (const name of ["CODECAST_LAUNCH_TOKEN", "CODECAST_CONVERSATION_ID", "CODECAST_CLOUD", "AGENT_RESOURCE_INDEX", "PORT_WEB", "CODECAST_PORT_WEB", "CODECAST_WORKTREE_PATH", "CODECAST_STABLE_MODE", "CODECAST_NO_MEMORY"]) expect(seen[name]).toBeUndefined();
    expect(seen.HOME).toBe(process.env.HOME as string);
    expect(seen.ALPHA_ONLY).toBe("alpha-only-value");
    // The password it was given is its own, not the login shell's.
    expect(seen.OPENCODE_PASSWORD).not.toBe("login-shell-password");
    expect(seen.OPENCODE_SERVER_PASSWORD).toBe(seen.OPENCODE_PASSWORD);
  });
});

describe("a provider profile's server", () => {
  test("is built by the profile's own environment: its roots, nothing of the machine's login, keys or variables, and a password of its own", async () => {
    const a = await startWith(serveKey("alpha"), "alpha", "alpha");
    const b = await startWith(serveKey("beta"), "beta", "beta");
    expect(a.h.record.pid).not.toBe(b.h.record.pid);
    expect(a.seen.XDG_DATA_HOME).toContain(path.join("opencode-profiles", "alpha", "data"));
    expect(b.seen.XDG_DATA_HOME).toContain(path.join("opencode-profiles", "beta", "data"));
    for (const seen of [a.seen, b.seen]) {
      expect(seen.GROQ_API_KEY).toBeUndefined();
      expect(seen.DEEPSEEK_API_KEY).toBeUndefined();
      expect(seen.ALPHA_ONLY).toBeUndefined();
      expect(seen.CODECAST_LAUNCH_TOKEN).toBeUndefined();
      expect(seen.PORT_WEB).toBeUndefined();
      expect(seen.CODECAST_NO_MEMORY).toBeUndefined();
    }
    expect(a.seen.OPENCODE_PASSWORD).not.toBe(b.seen.OPENCODE_PASSWORD);
    expect(a.h.auth).not.toBe(b.h.auth);
  });

  test("a server restarted by a host is the same: the host's variables, and the keys, stay out of it", async () => {
    const first = await startWith(serveKey("alpha"), "alpha", "first");
    process.kill(first.h.record.pid, "SIGKILL");
    for (let i = 0; i < 100 && isPidAlive(first.h.record.pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(readRecord(servePaths(serveKey("alpha"), dir))).not.toBeNull();
    const again = await startWith(serveKey("alpha"), "alpha", "again");
    expect(again.h.record.pid).not.toBe(first.h.record.pid);
    expect(again.seen.GROQ_API_KEY).toBeUndefined();
    expect(again.seen.CODECAST_LAUNCH_TOKEN).toBeUndefined();
  });
});

describe("a session's own shell environment", () => {
  test("is the server's without its password, with this session's variables on top of its own", async () => {
    const server = await serveEnvFor(undefined, hostEnv());
    const env = await sessionEnvironment({ ...server, OPENCODE_PASSWORD: "p1", OPENCODE_SERVER_PASSWORD: "p2" }, { PORT_WEB: "4100", CODECAST_LAUNCH_TOKEN: "mine", CODECAST_CONVERSATION_ID: "conv-mine" });
    for (const name of PASSWORD_VARS) expect(env[name]).toBeUndefined();
    expect(env.PORT_WEB).toBe("4100");
    expect(env.CODECAST_LAUNCH_TOKEN).toBe("mine");
    expect(env.CODECAST_CONVERSATION_ID).toBe("conv-mine");
    expect(env.AGENT_RESOURCE_INDEX).toBeUndefined();
    expect(env.CODECAST_PORT_WEB).toBeUndefined();
    expect(env.GROQ_API_KEY).toBe("fixture-groq-value");
    expect(env.HOME).toBe(process.env.HOME as string);
    expect(Object.values(env).every((v) => typeof v === "string")).toBe(true);
  });

  test("a variable named like a password but not one is kept", async () => {
    const env = await sessionEnvironment({ OPENCODE_PASSWORD_HINT: "kept", OPENCODE_PASSWORD: "dropped" }, {});
    expect(env).toEqual({ OPENCODE_PASSWORD_HINT: "kept" });
  });
});
