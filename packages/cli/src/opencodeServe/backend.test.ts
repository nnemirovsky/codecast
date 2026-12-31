// The daemon's backend with OpenCode hosts: real host processes (`cast _claude-sdk-host`) driving a real fake
// `opencode serve` process (testing/fakeOpencodeBin.ts). What the daemon's restart, a host's death and a person's answer do
// to a session on the server. Nothing here ran a real OpenCode.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UndeliverableMessageError } from "../terminalHold.js";
import { readHostState } from "../claudeSdk/client.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { until, fakeWorld } from "../claudeSdk/testing/harness.js";
import { backends, makeBackend, worlds, useBackends } from "../test-helpers/sdkBackendWorld.js";
import { isPidAlive } from "../pidAlive.js";
import { OpencodeApi } from "./api.js";
import { servePaths } from "./paths.js";
import { ensureServer, liveLeases, releaseLease } from "./serverProcess.js";
import { readRecord } from "./serverRecord.js";
import { opencodeDbPath } from "../opencodeStorage.js";
import { sentAs } from "./ledger.js";
import { fakeOpencode } from "./testing/shim.js";

useBackends();
const T = 120_000;
let serveDir: string;
let fake: ReturnType<typeof fakeOpencode>;
const saved = process.env.CODECAST_OPENCODE_SERVE_DIR;

beforeEach(() => {
  serveDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-backend-"));
  process.env.CODECAST_OPENCODE_SERVE_DIR = serveDir;
  fake = fakeOpencode();
});
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 200));
  const rec = readRecord(servePaths("machine", serveDir));
  if (rec) try { process.kill(rec.pid, "SIGKILL"); } catch {}
  fake.cleanup();
  fs.rmSync(serveDir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.CODECAST_OPENCODE_SERVE_DIR; else process.env.CODECAST_OPENCODE_SERVE_DIR = saved;
});

async function opencodeWorld(over: Parameters<typeof makeBackend>[2] = {}) {
  const world = fakeWorld([], {}, "oc");
  worlds.push(world);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const server = await ensureServer({ key: "machine", binary: fake.binary, cwd: world.dir, env, dir: serveDir, noLaunchd: true, lease: { id: "start" } });
  const api = new OpencodeApi({ baseUrl: server.baseUrl, auth: server.auth });
  const session = await api.createSession({ directory: world.dir });
  const spec: SdkLaunchSpec = { agent: "opencode", conversationId: "conv1", sessionId: session.id, resume: true, cwd: world.dir, executable: fake.binary, args: ["--auto"], env: {} };
  const b = makeBackend(world, () => null, over);
  await b.backend.start("conv1", spec);
  await releaseLease("machine", "start", { dir: serveDir });
  const sends = async (): Promise<number> => ((await (await fetch(`${server.baseUrl}/test/state`, { headers: { authorization: server.auth } })).json()) as { prompts: number }).prompts;
  return { ...b, world, api, spec, sessionId: session.id, sends };
}

const hostPid = (w: { world: { hostDir: string }; sessionId: string }) => readHostState(w.sessionId, w.world.hostDir)!.pid;

describe("OpenCode through the SDK backend", () => {
  test("a message is delivered once, even when the daemon delivers it again", async () => {
    const w = await opencodeWorld();
    expect(w.backend.owns("conv1")).toBe(true);
    expect(w.backend.conversationForSession(w.sessionId)).toBe("conv1");
    expect(await w.backend.deliver("conv1", "m1", "hello")).toBe("sent");
    const id = sentAs(w.sessionId, "m1")!;
    expect(await w.api.message(w.sessionId, id)).toBe("found");
    expect(await w.backend.deliver("conv1", "m1", "hello")).toBe("sent");
    await until(() => w.activity.some((a) => a.status === "working" || a.status === "thinking"), 60_000, "the turn");
  }, T);

  test("a command the server cannot run is not delivered, and is not retried", async () => {
    const w = await opencodeWorld();
    await expect(w.backend.deliver("conv1", "m1", "/undo")).rejects.toBeInstanceOf(UndeliverableMessageError);
    await expect(w.backend.deliver("conv1", "m2", "/undo")).rejects.toThrow("/undo does not work in a session without a terminal yet");
  }, T);

  test("a host that dies in a turn is resumed on the same server and the same session by the next delivery", async () => {
    const w = await opencodeWorld();
    await w.backend.deliver("conv1", "m1", "a long job");
    await until(() => w.activity.some((a) => a.status === "working" || a.status === "thinking"), 60_000, "the turn");
    const serverPid = readRecord(servePaths("machine", serveDir))!.pid;
    process.kill(hostPid(w), "SIGKILL");
    await until(() => w.stopped.length || null, 60_000, "the host gone");
    // The server went on running the turn; a second server is never started beside it.
    expect(isPidAlive(serverPid)).toBe(true);
    expect([...await w.api.active()]).toEqual([w.sessionId]);
    expect(await w.backend.deliver("conv1", "m2", "and then this")).toBe("sent");
    expect(readRecord(servePaths("machine", serveDir))!.pid).toBe(serverPid);
    expect(w.backend.sessionFor("conv1")).toBe(w.sessionId);
    const ledgerId = sentAs(w.sessionId, "m2")!;
    expect(await w.api.message(w.sessionId, ledgerId)).toBe("found");
  }, T);

  test("a message the daemon retries after the host died is not sent again when OpenCode's store already holds it", async () => {
    const w = await opencodeWorld();
    await w.backend.deliver("conv1", "m1", "hello [end]");
    const id = sentAs(w.sessionId, "m1")!;
    process.kill(hostPid(w), "SIGKILL");
    await until(() => w.stopped.length || null, 60_000, "the host gone");
    // OpenCode's own store (read only, by its path under HOME) holds the message: this is what the daemon asks, not a transcript.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const file = opencodeDbPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const { Database } = await import("bun:sqlite");
      const db = new Database(file);
      db.run("CREATE TABLE session_message (session_id TEXT, id TEXT)");
      db.run("INSERT INTO session_message VALUES (?, ?)", [w.sessionId, id]);
      db.close();
      expect(await w.sends()).toBe(1);
      expect(await w.backend.deliver("conv1", "m1", "hello [end]", "ignored-uuid")).toBe("sent");
      // The server was not asked for it a second time.
      expect(await w.sends()).toBe(1);
      // And the daemon's own note of the send is cleared: it found the message already there, not a send still to prove.
      const kept = JSON.parse(fs.readFileSync(path.join(w.world.hostDir, "conversations.json"), "utf-8")).conv1.sentAt ?? {};
      expect(Object.keys(kept)).not.toContain("m1");
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, T);

  test("a restarted daemon finds the host with its permission request still open, and a person's answer reaches the server once", async () => {
    const w = await opencodeWorld();
    await w.backend.deliver("conv1", "m1", "run it [required]");
    await until(() => w.permissions.length || null, 60_000, "the request");
    expect(w.permissions[0]).toMatchObject({ toolName: "external_directory" });
    w.backend.detachAll();
    backends.splice(backends.indexOf(w.backend), 1);
    const second = makeBackend(w.world, () => ({ behavior: "allow" }));
    await second.backend.reattachAll();
    await until(() => second.permissions.length || null, 60_000, "the request again");
    expect(second.permissions[0]!.requestId).toBe(w.permissions[0]!.requestId);
    await until(async () => (await w.api.permissions(w.sessionId)).length === 0 || null, 60_000, "answered");
  }, T);

  test("a session that is forgotten leaves no ledger file behind", async () => {
    const w = await opencodeWorld();
    await w.backend.deliver("conv1", "m1", "hello");
    const file = path.join(serveDir, "ledgers", `${w.sessionId}.json`);
    expect(fs.existsSync(file)).toBe(true);
    await w.backend.stop("conv1", { forget: true });
    await until(() => !fs.existsSync(file) || null, 30_000, "the ledger to go");
  }, T);

  test("a start that fails leaves the ledger, so a message the person sent is never sent again under a new id", async () => {
    const w = await opencodeWorld();
    await w.backend.deliver("conv1", "m1", "hello");
    const id = sentAs(w.sessionId, "m1")!;
    const file = path.join(serveDir, "ledgers", `${w.sessionId}.json`);
    expect(await w.sends()).toBe(1);
    w.backend.detachAll();
    backends.splice(backends.indexOf(w.backend), 1);
    // Something else keeps the server up (the fake forgets its sessions with it), while a daemon whose host cannot start fails and forgets the session, which is not its end.
    await ensureServer({ key: "machine", binary: fake.binary, cwd: w.world.dir, env: { PATH: process.env.PATH, HOME: process.env.HOME }, dir: serveDir, noLaunchd: true, lease: { id: "keep" } });
    const bad = makeBackend(w.world, () => null, {}, ["/bin/false"], 3_000);
    await expect(bad.backend.start("conv1", w.spec)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 2_500));
    expect(fs.existsSync(file)).toBe(true);
    expect(sentAs(w.sessionId, "m1")).toBe(id);
    // The person's retry of the same message, once a host does start, finds it and sends nothing.
    const good = makeBackend(w.world);
    await good.backend.start("conv1", w.spec);
    expect(await good.backend.deliver("conv1", "m1", "hello")).toBe("sent");
    expect(sentAs(w.sessionId, "m1")).toBe(id);
    expect(await w.sends()).toBe(1);
  }, T);

  test("the last session to leave stops the server", async () => {
    const w = await opencodeWorld();
    const pid = readRecord(servePaths("machine", serveDir))!.pid;
    expect(liveLeases("machine", { dir: serveDir })).toEqual([w.sessionId]);
    await w.backend.stop("conv1", { forget: true });
    await until(() => !isPidAlive(pid) || null, 30_000, "the server to stop");
  }, T);
});
