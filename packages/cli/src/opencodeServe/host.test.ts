// The direct host running an OpenCode session (session.ts) against the fake `opencode serve` as a REAL server process
// (testing/fakeOpencodeBin.ts). The host, socket protocol and daemon client are the real ones the Claude SDK backend
// uses; "the daemon restarts" is the client closing and a new one connecting while the host and the server go on.
// Nothing here ran a real OpenCode.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { runClaudeSdkHost } from "../claudeSdk/host.js";
import { SdkHostClient } from "../claudeSdk/client.js";
import { sdkHostPaths } from "../claudeSdk/paths.js";
import { until } from "../claudeSdk/testing/harness.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import type { SdkPermissionRequest } from "../claudeSdk/protocol.js";
import { isPidAlive } from "../pidAlive.js";
import { OpencodeApi } from "./api.js";
import { servePaths } from "./paths.js";
import { ensureServer, liveLeases } from "./serverProcess.js";
import { opencodeHostSession } from "./hostSession.js";
import { readRecord } from "./serverRecord.js";
import { fakeOpencode } from "./testing/shim.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
}, 30_000);

const T = 30_000;

async function world(args: string[] = ["-m", "anthropic/claude-x"], o: { missing?: boolean; releaseStart?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-host-"));
  const serveDir = path.join(dir, "serve");
  const fake = fakeOpencode();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, CODECAST_OPENCODE_SERVE_DIR: serveDir };
  // The host runs in this process here, and reads the server's directory from the process environment as a real host does.
  const savedDir = process.env.CODECAST_OPENCODE_SERVE_DIR;
  process.env.CODECAST_OPENCODE_SERVE_DIR = serveDir;
  // What the daemon does before it starts a host: the server, and the session on it.
  // The daemon's start lease. With `releaseStart` it names a process that is gone, so only the host's own lease holds the server.
  const gone = o.releaseStart ? spawn("true", [], { stdio: "ignore" }) : null;
  if (gone) await new Promise((r) => gone.on("exit", r));
  const server = await ensureServer({ key: "machine", binary: fake.binary, cwd: dir, env, dir: serveDir, noLaunchd: true, lease: { id: "start", ...(gone ? { pid: gone.pid } : {}) } });
  const created = await new OpencodeApi({ baseUrl: server.baseUrl, auth: server.auth }).createSession({ directory: dir });
  const sessionId = o.missing ? "ses_not_on_the_server" : created.id;

  const spec: SdkLaunchSpec = { agent: "opencode", conversationId: "conv1", sessionId, resume: true, cwd: dir, executable: fake.binary, args, env: {} };
  const hostDir = path.join(dir, "hosts");
  fs.mkdirSync(hostDir);
  const paths = sdkHostPaths(sessionId, hostDir);
  let exited = false;
  // Whether the server was still recorded when the host was told to go: stopping a server removes its record once the process is gone, so a host that left in time finds none.
  let serverAtExit: boolean | null = null;
  const serverPid = readRecord(servePaths("machine", serveDir))!.pid;
  const host = await runClaudeSdkHost({ spec, paths, env, log: () => {}, onExit: () => { serverAtExit = readRecord(servePaths("machine", serveDir)) !== null; exited = true; } });
  const connect = async () => {
    const client = new SdkHostClient(sessionId, hostDir);
    const seen = { permissions: [] as SdkPermissionRequest[], results: [] as Array<{ subtype: string; isError: boolean; error: { kind: string; message: string } | null }> };
    client.on("permission", (p) => seen.permissions.push(p));
    client.on("result", (r) => seen.results.push(r));
    await client.connect();
    cleanups.push(() => client.close());
    return { client, seen };
  };
  cleanups.push(async () => {
    await host.stop();
    const rec = readRecord(servePaths("machine", serveDir));
    if (rec) try { process.kill(rec.pid, "SIGKILL"); } catch {}
    fake.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedDir === undefined) delete process.env.CODECAST_OPENCODE_SERVE_DIR; else process.env.CODECAST_OPENCODE_SERVE_DIR = savedDir;
  });
  const api = new OpencodeApi({ baseUrl: server.baseUrl, auth: server.auth });
  return { host, connect, sessionId, serveDir, server, api, dir, exited: () => exited, serverAtExit: () => serverAtExit, serverPid };
}

describe("an OpenCode host", () => {
  test("lands idle on the session the daemon created, and holds a lease on the server", async () => {
    const w = await world();
    const info = await w.host.session.ready;
    expect(info).toMatchObject({ version: "2.5.1", model: "anthropic/claude-x", permissionMode: "default" });
    const { client } = await w.connect();
    await until(() => client.state?.status === "idle" || null, T, "idle");
    expect(client.state?.claudeSessionId).toBe(w.sessionId);
    expect(liveLeases("machine", { dir: w.serveDir }).sort()).toEqual([w.sessionId, "start"].sort());
  }, T);

  test("a restart of the daemon in the middle of a turn does not end it, and the new daemon can stop it", async () => {
    const w = await world();
    const first = await w.connect();
    expect((await first.client.send("m1", "a long job")).ok).toBe(true);
    await until(() => first.client.state?.status === "working" || null, T, "working");
    // The daemon restarts: its connection goes, the host and the server stay.
    first.client.close();
    const second = await w.connect();
    expect(second.client.state?.status).toBe("working");
    expect([...await w.api.active()]).toEqual([w.sessionId]);
    // Stop is a real interrupt through the server.
    expect((await second.client.interrupt()).ok).toBe(true);
    await until(() => second.client.state?.status === "idle" || null, T, "idle");
    expect(second.seen.results.map((r) => r.subtype)).toEqual(["interrupted"]);
    expect([...await w.api.active()]).toEqual([]);
  }, T);

  test("a restart with a permission request open shows the same request, and the answer is taken once", async () => {
    const w = await world();
    const first = await w.connect();
    await first.client.send("m1", "run it [ask]");
    const asked = await until(() => first.seen.permissions[0] ?? null, T, "the request");
    expect(asked).toMatchObject({ toolName: "bash", input: { resources: ["rm -rf build"] } });
    first.client.close();
    const second = await w.connect();
    expect(second.client.state?.status).toBe("needs_input");
    expect(second.client.state?.pending.map((p) => p.requestId)).toEqual([asked.requestId]);
    expect((await second.client.answer(asked.requestId, { behavior: "allow" })).ok).toBe(true);
    await until(() => second.client.state?.pending.length === 0 || null, T, "answered");
    const again = await second.client.answer(asked.requestId, { behavior: "allow" });
    expect(again).toMatchObject({ ok: false, error: "not pending" });
    expect(await w.api.permissions(w.sessionId)).toEqual([]);
  }, T);

  test("a command the server cannot run is refused by name, and the host says it is a definite no", async () => {
    const w = await world();
    const { client } = await w.connect();
    const reply = await client.send("m1", "/share");
    expect(reply).toMatchObject({ ok: false, data: { kind: "refused" } });
    expect(reply.error).toContain("/share does not work in a session without a terminal yet");
  }, T);

  test("a message that could not be sent at all is not tagged as a refusal: the daemon retries it", async () => {
    const w = await world(undefined, { releaseStart: true });
    await w.host.session.ready;
    const { client } = await w.connect();
    await w.host.session.stop();
    const reply = await client.send("m1", "hello");
    expect(reply.ok).toBe(false);
    expect((reply.data as { kind?: string } | undefined)?.kind).toBeUndefined();
    expect(reply.error).toContain("not sent");
  }, T);

  test("the same message sent twice reaches OpenCode once", async () => {
    const w = await world();
    const { client } = await w.connect();
    await client.send("m1", "hello [end]");
    expect((await client.send("m1", "hello [end]")).data).toMatchObject({ duplicate: true });
    await until(() => client.state?.status === "idle" || null, T, "idle");
  }, T);

  test("a failed turn is shown with its cause", async () => {
    const w = await world();
    const { client, seen } = await w.connect();
    await client.send("m1", "go [fail]");
    await until(() => seen.results[0] ?? null, T, "the result");
    expect(seen.results[0]).toMatchObject({ isError: true, error: { kind: "authentication_failed", message: "bad key" } });
  }, T);

  test("the server dying in a turn ends the turn with a failure, and the host stays up for the next message", async () => {
    const w = await world();
    const { client, seen } = await w.connect();
    await client.send("m1", "a long job");
    await until(() => client.state?.status === "working" || null, T, "working");
    process.kill(readRecord(servePaths("machine", w.serveDir))!.pid, "SIGKILL");
    await until(() => seen.results[0] ?? null, 40_000, "the failure");
    expect(seen.results[0]!.error?.message).toContain("OpenCode server stopped");
    await until(() => client.state?.status === "idle" || null, T, "idle");
    expect(w.exited()).toBe(false);
  }, 60_000);

  test("stopping the host leaves the server, and the server stops with its last session", async () => {
    const w = await world();
    await w.host.session.ready;
    const { client } = await w.connect();
    const pid = readRecord(servePaths("machine", w.serveDir))!.pid;
    // The daemon's own start lease goes as it does in tryStartOpencode.
    const { releaseLease } = await import("./serverProcess.js");
    await releaseLease("machine", "start", { dir: w.serveDir });
    expect(isPidAlive(pid)).toBe(true);
    expect((await client.stop()).ok).toBe(true);
    await until(() => !isPidAlive(pid) || null, 20_000, "the server to stop");
  }, T);

  test("OpenCode updated on disk while its server runs: the same major is adopted, another is left in the terminal and holds no lease", async () => {
    const w = await world();
    await w.host.session.ready;
    const spec = (executable: string, sessionId: string): SdkLaunchSpec => ({ agent: "opencode", conversationId: "conv2", sessionId, resume: true, cwd: w.dir, executable, args: [], env: {} });
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const newer = fakeOpencode("2.6.6");
    const future = fakeOpencode("3.0.0");
    cleanups.push(() => { newer.cleanup(); future.cleanup(); });
    const pid = readRecord(servePaths("machine", w.serveDir))!.pid;
    const same = opencodeHostSession(spec(newer.binary, w.sessionId), env, () => {});
    await same.ready;
    expect(readRecord(servePaths("machine", w.serveDir))!.pid).toBe(pid);
    const other = await new OpencodeApi({ baseUrl: w.server.baseUrl, auth: w.server.auth }).createSession({ directory: w.dir });
    const moved = opencodeHostSession(spec(future.binary, other.id), env, () => {});
    await expect(moved.ready).rejects.toThrow("OpenCode is version 3");
    expect(liveLeases("machine", { dir: w.serveDir })).not.toContain(other.id);
    expect(isPidAlive(pid)).toBe(true);
  }, T);

  test("a 1.x OpenCode never gets a server session, and holds no lease", async () => {
    const w = await world();
    await w.host.session.ready;
    const old = fakeOpencode("1.18.3");
    cleanups.push(() => old.cleanup());
    const created = await new OpencodeApi({ baseUrl: w.server.baseUrl, auth: w.server.auth }).createSession({ directory: w.dir });
    const spec: SdkLaunchSpec = { agent: "opencode", conversationId: "conv3", sessionId: created.id, resume: true, cwd: w.dir, executable: old.binary, args: [], env: {} };
    const session = opencodeHostSession(spec, { PATH: process.env.PATH, HOME: process.env.HOME }, () => {});
    await expect(session.ready).rejects.toThrow("OpenCode 2 or newer");
    expect(liveLeases("machine", { dir: w.serveDir })).not.toContain(created.id);
  }, T);

  test("the last session leaving stops the server before the host exits, not after", async () => {
    const w = await world(undefined, { releaseStart: true });
    await w.host.session.ready;
    const { client } = await w.connect();
    expect(isPidAlive(w.serverPid)).toBe(true);
    expect((await client.stop()).ok).toBe(true);
    await until(() => w.exited() || null, 20_000, "the host's exit");
    expect(w.serverAtExit()).toBe(false);
  }, T);

  test("a host that failed to come up leaves the server before it exits too", async () => {
    const w = await world(undefined, { missing: true, releaseStart: true });
    await until(() => w.exited() || null, 30_000, "the host's exit");
    expect(w.serverAtExit()).toBe(false);
    await until(() => !isPidAlive(w.serverPid) || null, 10_000, "the server's process to be gone");
  }, T);

  test("a host that stops while another session still holds the server leaves it running", async () => {
    const w = await world(undefined, { releaseStart: true });
    await w.host.session.ready;
    const { acquireLease } = await import("./serverProcess.js");
    acquireLease("machine", "another-session", { dir: w.serveDir });
    const { client } = await w.connect();
    expect((await client.stop()).ok).toBe(true);
    await until(() => w.exited() || null, 20_000, "the host's exit");
    expect(w.serverAtExit()).toBe(true);
  }, T);
});
