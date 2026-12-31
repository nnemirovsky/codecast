// The OpenCode server codecast runs for no-terminal sessions: started once per key, adopted only when provably ours,
// never reachable from another profile, and stopped when its last session leaves. The server is the fake `opencode`
// (testing/fakeOpencodeBin.ts) as a real detached process: no real OpenCode ran.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { acquireFileLock } from "../lockFile.js";
import { isPidAlive } from "../pidAlive.js";
import { processStartOf } from "../processStart.js";
import { acquireLease, ensureServer, liveLeases, releaseLease, startDelayMs, stopServer, sweepServers, watchServers, serverPids } from "./serverProcess.js";
import { servePaths, serveKey } from "./paths.js";
import { OpencodeApi } from "./api.js";
import { basicAuth, proveServer, readInfo, readPassword, readRecord, writeRecord } from "./serverRecord.js";
import { startFakeServe, type FakeServe } from "./testing/fakeServe.js";
import { fakeOpencode } from "./testing/shim.js";

let dir: string;
let fake: ReturnType<typeof fakeOpencode>;
const started = new Set<number>();
const extra: FakeServe[] = [];
const victims: number[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-serve-test-"));
  fake = fakeOpencode();
});
afterEach(async () => {
  // Only what these tests started, by pid.
  for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch {}
  for (const pid of victims) try { process.kill(pid, "SIGKILL"); } catch {}
  started.clear();
  victims.length = 0;
  for (const s of extra.splice(0)) s.stop();
  fake.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

const opts = (key: string, env: NodeJS.ProcessEnv = {}) => ({ key, binary: fake.binary, cwd: dir, env: { PATH: process.env.PATH, ...env }, dir, noLaunchd: true, startTimeoutMs: 30_000 });
const ensure = async (key: string, env?: NodeJS.ProcessEnv) => {
  const handle = await ensureServer(opts(key, env));
  started.add(handle.record.pid);
  return handle;
};
const dead = async (pid: number) => { for (let i = 0; i < 100 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !isPidAlive(pid); };

describe("starting the server", () => {
  test("listens on 127.0.0.1 only and keeps its password out of the argv, the record and the log", async () => {
    const out = path.join(dir, "env.json");
    const argvOut = path.join(dir, "argv.json");
    const pwOut = path.join(dir, "pw.txt");
    const h = await ensure("machine", { FAKE_OPENCODE_ENV_OUT: out, FAKE_OPENCODE_ARGV_OUT: argvOut, FAKE_OPENCODE_PASSWORD_OUT: pwOut });
    const paths = servePaths("machine", dir);
    const password = readPassword(paths)!;
    expect(password.length).toBeGreaterThan(20);
    expect(JSON.parse(fs.readFileSync(argvOut, "utf-8"))).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
    expect(h.baseUrl).toBe(`http://127.0.0.1:${h.record.port}`);
    // The child got it twice (2.x reads OPENCODE_PASSWORD first), and nothing else holds it.
    expect(fs.readFileSync(pwOut, "utf-8")).toBe(`${password}|${password}`);
    for (const file of [paths.record, paths.log, argvOut]) expect(fs.readFileSync(file, "utf-8")).not.toContain(password);
    expect(fs.statSync(paths.password).mode & 0o777).toBe(0o600);
    expect(fs.statSync(paths.dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(paths.log).mode & 0o777).toBe(0o600);
    expect(await readInfo(fetch, h.baseUrl, basicAuth("wrong"))).toEqual({ ok: false, why: "refused the password" });
    expect((await readInfo(fetch, h.baseUrl, h.auth)).ok).toBe(true);
    const ps = Bun.spawnSync(["ps", "-o", "args=", "-p", String(h.record.pid)]).stdout.toString();
    expect(ps).not.toContain(password);
  });

  test("a second ensure adopts the running server instead of starting another", async () => {
    const a = await ensure("machine");
    const b = await ensure("machine");
    expect(b.record).toEqual(a.record);
    expect(b.auth).toBe(a.auth);
  });

  test("two processes asking at once start one server", async () => {
    const [a, b] = await Promise.all([ensure("machine"), ensure("machine")]);
    expect(b.record.pid).toBe(a.record.pid);
  });

  test("two profiles get two servers, and neither sees the other's environment or password", async () => {
    const envA = path.join(dir, "a.json");
    const envB = path.join(dir, "b.json");
    const a = await ensure(serveKey("alpha"), { FAKE_OPENCODE_ENV_OUT: envA, XDG_DATA_HOME: "/profiles/alpha/data", ALPHA_ONLY_KEY: "alpha-secret-value" });
    const b = await ensure(serveKey("beta"), { FAKE_OPENCODE_ENV_OUT: envB, XDG_DATA_HOME: "/profiles/beta/data" });
    expect(a.record.pid).not.toBe(b.record.pid);
    expect(a.record.port).not.toBe(b.record.port);
    expect(a.auth).not.toBe(b.auth);
    const seenByB = fs.readFileSync(envB, "utf-8");
    expect(seenByB).not.toContain("alpha-secret-value");
    expect(seenByB).not.toContain("/profiles/alpha");
    expect(JSON.parse(fs.readFileSync(envA, "utf-8")).XDG_DATA_HOME).toBe("/profiles/alpha/data");
    // A's password does not open B's server.
    expect((await readInfo(fetch, b.baseUrl, a.auth)).ok).toBe(false);
  });

  test("a version that cannot be read or is 1.x is the caller's refusal, never a start (ensure starts what it is told to)", async () => {
    // The gate lives in selectors.ts; here the child is asked for its config once and the answer is kept off the argv.
    const h = await ensureServer({ ...opts("machine"), configContent: async () => JSON.stringify({ automations: false }) });
    started.add(h.record.pid);
    expect(h.record.version).toBe("2.5.1");
  });
});

describe("adopting a server after a restart", () => {
  test("proves it by pid, start time, password and the pid it reports", async () => {
    const h = await ensure("machine");
    const proof = await proveServer(servePaths("machine", dir));
    expect(proof.kind).toBe("ours");
    // The daemon that started it is gone: a new process proves it from the files alone.
    expect(readRecord(servePaths("machine", dir))).toEqual(h.record);
  });

  test("a pid that was reused is not adopted, and is not signalled", async () => {
    const victim = spawn("sleep", ["300"], { stdio: "ignore", detached: true });
    victims.push(victim.pid!);
    const paths = servePaths("machine", dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(paths.password, "pw-of-a-server-that-died");
    writeRecord(paths, { key: "machine", pid: victim.pid!, start: "an-earlier-life-of-this-pid", port: 9, startedAt: 1, binary: "opencode" });
    expect((await proveServer(paths)).kind).toBe("reused");
    expect(await stopServer("machine", { dir })).toBe("not ours");
    expect(isPidAlive(victim.pid!)).toBe(true);
    // And asking for a server starts a new one on its own, leaving the stranger running.
    const h = await ensure("machine");
    expect(h.record.pid).not.toBe(victim.pid);
    expect(isPidAlive(victim.pid!)).toBe(true);
  });

  test("our own server whose password is refused is stopped before another starts, and a stranger on its port is left alone", async () => {
    const stranger = startFakeServe({ password: "someone-elses" });
    extra.push(stranger);
    const ours = spawn("sleep", ["300"], { stdio: "ignore", detached: true });
    victims.push(ours.pid!);
    const paths = servePaths("machine", dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(paths.password, "our-old-password");
    // The recorded process is the one we started (its start matches), the port is the stranger's: the password does not open it.
    writeRecord(paths, { key: "machine", pid: ours.pid!, start: processStartOf(ours.pid!)!, port: stranger.port, startedAt: 1, binary: "opencode" });
    expect(await proveServer(paths)).toEqual({ kind: "foreign", why: "refused the password" });
    const h = await ensure("machine");
    expect(h.record.port).not.toBe(stranger.port);
    expect(await dead(ours.pid!)).toBe(true);
    expect(stranger.requests.length).toBeGreaterThan(0);
    expect((await readInfo(fetch, stranger.url, basicAuth("someone-elses"))).ok).toBe(true);
  });

  test("our own server whose password file is gone is stopped before another starts", async () => {
    const first = await ensure("machine");
    fs.rmSync(servePaths("machine", dir).password);
    const second = await ensure("machine");
    expect(second.record.pid).not.toBe(first.record.pid);
    expect(await dead(first.record.pid)).toBe(true);
  });

  test("a live process whose start cannot be read keeps its record, and is not signalled", async () => {
    const first = await ensure("machine");
    expect(await stopServer("machine", { dir, startOf: () => null })).toBe("unreadable");
    expect(readRecord(servePaths("machine", dir))).toEqual(first.record);
    expect(isPidAlive(first.record.pid)).toBe(true);
  });

  test("an answer that names another pid is not ours", async () => {
    const stranger = startFakeServe({ password: "same-password", pid: 424242 });
    extra.push(stranger);
    const ours = spawn("sleep", ["300"], { stdio: "ignore", detached: true });
    victims.push(ours.pid!);
    const paths = servePaths("machine", dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(paths.password, "same-password");
    writeRecord(paths, { key: "machine", pid: ours.pid!, start: processStartOf(ours.pid!)!, port: stranger.port, startedAt: 1, binary: "opencode" });
    expect(await proveServer(paths)).toEqual({ kind: "foreign", why: "answers with another pid" });
  });

  test("a server that keeps dying is not started again at once, by any host", async () => {
    const a = await ensure("machine");
    process.kill(a.record.pid, "SIGKILL");
    expect(await dead(a.record.pid)).toBe(true);
    const b = await ensure("machine"); // the first death: started again at once
    process.kill(b.record.pid, "SIGKILL");
    expect(await dead(b.record.pid)).toBe(true);
    // The second death: two seconds before the next start, the same for every host that asks.
    await expect(ensure("machine")).rejects.toThrow("stopped 2 times in ten minutes");
    await expect(ensure("machine")).rejects.toThrow("is not started again for");
    expect(startDelayMs(1)).toBe(0);
    expect(startDelayMs(2)).toBe(2000);
    expect(startDelayMs(4)).toBe(8000);
    expect(startDelayMs(20)).toBe(60_000);
  });

  test("a server stopped on purpose, over and over, is never held back", async () => {
    for (let i = 0; i < 3; i++) {
      const h = await ensureServer({ ...opts("machine"), lease: { id: `s${i}` } });
      started.add(h.record.pid);
      await releaseLease("machine", `s${i}`, { dir });
    }
    const last = await ensure("machine");
    expect(isPidAlive(last.record.pid)).toBe(true);
  });

  test("our process that does not answer yet is waited for, never replaced by a second", async () => {
    const h = await ensure("machine");
    const paths = servePaths("machine", dir);
    const silent = (async () => { throw new Error("busy"); }) as unknown as typeof fetch;
    await expect(ensureServer({ ...opts("machine"), startTimeoutMs: 600, proof: { fetch: silent } })).rejects.toThrow("does not answer");
    expect(readRecord(paths)).toEqual(h.record);
    expect(isPidAlive(h.record.pid)).toBe(true);
  });

  test("a look gives up on a server that does not answer after its own short wait, a start after its long one", async () => {
    await ensure("machine");
    const silent = (async () => { throw new Error("busy"); }) as unknown as typeof fetch;
    const began = Date.now();
    await expect(ensureServer({ ...opts("machine"), startTimeoutMs: 60_000, answerWaitMs: 600, proof: { fetch: silent } })).rejects.toThrow("does not answer");
    expect(Date.now() - began).toBeLessThan(10_000);
    // Without the short wait, the long one holds: it is still waiting after the look's bound has passed.
    const long = ensureServer({ ...opts("machine"), startTimeoutMs: 60_000, proof: { fetch: silent } });
    const outcome = await Promise.race([long.then(() => "returned", () => "gave up"), new Promise((r) => setTimeout(() => r("waiting"), 2_500))]);
    expect(outcome).toBe("waiting");
    long.catch(() => {});
  });

  test("a record whose process is gone is dropped and a server starts again", async () => {
    const a = await ensure("machine");
    process.kill(a.record.pid, "SIGKILL");
    expect(await dead(a.record.pid)).toBe(true);
    const b = await ensure("machine");
    expect(b.record.pid).not.toBe(a.record.pid);
    expect(b.auth).not.toBe(a.auth);
  });
});

describe("leases and the last session leaving", () => {
  test("the server stops when the last session leaves, and not before", async () => {
    const h = await ensureServer({ ...opts("machine"), lease: { id: "s1" } });
    started.add(h.record.pid);
    await ensureServer({ ...opts("machine"), lease: { id: "s2" } });
    expect(liveLeases("machine", { dir }).sort()).toEqual(["s1", "s2"]);
    expect(await releaseLease("machine", "s1", { dir })).toBe(false);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(await releaseLease("machine", "s2", { dir })).toBe(true);
    expect(await dead(h.record.pid)).toBe(true);
    const paths = servePaths("machine", dir);
    for (const f of [paths.record, paths.password]) expect(fs.existsSync(f)).toBe(false);
  });

  test("a lease whose holder died holds nothing, and the sweep stops a server nobody uses", async () => {
    const gone = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => gone.on("exit", r));
    const h = await ensure("machine");
    acquireLease("machine", "ghost", { dir, pid: gone.pid });
    expect(liveLeases("machine", { dir })).toEqual([]);
    acquireLease("machine", "ghost", { dir, pid: gone.pid });
    expect(await sweepServers({ dir })).toEqual(["machine"]);
    expect(await dead(h.record.pid)).toBe(true);
  });

  test("the sweep leaves a server a live session uses", async () => {
    const h = await ensureServer({ ...opts("machine"), lease: { id: "live" } });
    started.add(h.record.pid);
    expect(await sweepServers({ dir })).toEqual([]);
    expect(isPidAlive(h.record.pid)).toBe(true);
  });

  test("one profile's last session leaving stops that profile's server only", async () => {
    const a = await ensureServer({ ...opts(serveKey("alpha")), lease: { id: "a1" } });
    const b = await ensureServer({ ...opts(serveKey("beta")), lease: { id: "b1" } });
    started.add(a.record.pid); started.add(b.record.pid);
    await releaseLease(serveKey("alpha"), "a1", { dir });
    expect(await dead(a.record.pid)).toBe(true);
    expect(isPidAlive(b.record.pid)).toBe(true);
  });
});

describe("a server with a turn still running", () => {
  test("is not stopped by the sweep, and is once the turn is over", async () => {
    const h = await ensure("machine");
    const api = new OpencodeApi({ baseUrl: h.baseUrl, auth: h.auth });
    const session = await api.createSession({ directory: dir });
    expect((await api.prompt(session.id, { id: "msg_t1", text: "go" })).kind).toBe("accepted");
    expect([...await api.active()]).toEqual([session.id]);
    // The host that held the session died: its lease names a dead pid.
    const gone = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => gone.on("exit", r));
    acquireLease("machine", "ghost", { dir, pid: gone.pid });
    expect(await sweepServers({ dir })).toEqual([]);
    expect(isPidAlive(h.record.pid)).toBe(true);
    await api.interrupt(session.id);
    expect(await sweepServers({ dir })).toEqual(["machine"]);
    expect(await dead(h.record.pid)).toBe(true);
  });
});

describe("where the server runs", () => {
  test("in the shared memory kind: it outlives the host that started it and serves every session of its profile", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "serverProcess.ts"), "utf-8");
    expect(source).toContain('spawnScoped("shared",');
    expect(source).not.toContain('spawnScoped("agent",');
  });
});

describe("sessions of one profile starting and leaving at once", () => {
  const settled = (p: Promise<unknown>) => Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), 400))]);

  test("the last session leaving waits for a session that is joining, and the server stays for it", async () => {
    const h = await ensureServer({ ...opts("machine"), lease: { id: "s1" } });
    started.add(h.record.pid);
    const paths = servePaths("machine", dir);
    // A joiner is inside the profile's lock (read the record, adopt, write its lease) while the last session leaves.
    const unlock = await acquireFileLock(paths.lock);
    const leaving = releaseLease("machine", "s1", { dir });
    expect(await settled(leaving)).toBe(false);
    acquireLease("machine", "s2", { dir });
    unlock();
    expect(await leaving).toBe(false);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(liveLeases("machine", { dir })).toEqual(["s2"]);
  });

  test("a session starting waits for a stop in progress, and then starts a server of its own instead of adopting the one being stopped", async () => {
    const h = await ensureServer({ ...opts("machine"), lease: { id: "s1" } });
    started.add(h.record.pid);
    const paths = servePaths("machine", dir);
    const unlock = await acquireFileLock(paths.lock);
    const joining = ensureServer({ ...opts("machine"), lease: { id: "s2" } });
    expect(await settled(joining)).toBe(false);
    // The stop finishes inside the lock, as releaseLease's does.
    await stopServer("machine", { dir });
    unlock();
    const next = await joining;
    started.add(next.record.pid);
    expect(next.record.pid).not.toBe(h.record.pid);
    expect(isPidAlive(next.record.pid)).toBe(true);
    expect(liveLeases("machine", { dir })).toContain("s2");
  });

  test("a lock its holder died holding does not block the next session", async () => {
    const gone = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => gone.on("exit", r));
    const paths = servePaths("machine", dir);
    fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: gone.pid, at: Date.now(), token: "dead" }));
    const t0 = Date.now();
    const h = await ensureServer({ ...opts("machine"), lease: { id: "s1" } });
    started.add(h.record.pid);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(isPidAlive(h.record.pid)).toBe(true);
  });

  test("a server that died with several sessions on it is replaced by one server for all of them", async () => {
    const first = await ensureServer({ ...opts("machine"), lease: { id: "s1" } });
    await ensureServer({ ...opts("machine"), lease: { id: "s2" } });
    process.kill(first.record.pid, "SIGKILL");
    expect(await dead(first.record.pid)).toBe(true);
    const [a, b, c] = await Promise.all(["s1", "s2", "s3"].map((id) => ensureServer({ ...opts("machine"), lease: { id } })));
    started.add(a!.record.pid);
    expect(a!.record.pid).not.toBe(first.record.pid);
    expect(b!.record.pid).toBe(a!.record.pid);
    expect(c!.record.pid).toBe(a!.record.pid);
    expect(b!.auth).toBe(a!.auth);
    expect(isPidAlive(a!.record.pid)).toBe(true);
  });
});

describe("a server nobody uses is found by the sweep that goes on running", () => {
  const gone = async () => { const p = spawn("true", [], { stdio: "ignore" }); await new Promise((r) => p.on("exit", r)); return p.pid!; };

  test("a host that was killed leaves a lease nobody releases, and a later tick stops the server", async () => {
    const h = await ensureServer({ ...opts("machine"), lease: { id: "killed-host" } });
    started.add(h.record.pid);
    // The host died without leaving: its lease names a pid that is gone.
    acquireLease("machine", "killed-host", { dir, pid: await gone() });
    const stop = watchServers({ dir, everyMs: 100 });
    try {
      expect(await dead(h.record.pid)).toBe(true);
    } finally {
      stop();
    }
  });

  test("a server held up by a turn that is still running is stopped by a later tick, once the turn is over", async () => {
    const h = await ensureServer({ ...opts("machine"), lease: { id: "s1" } });
    started.add(h.record.pid);
    const api = new OpencodeApi({ baseUrl: h.baseUrl, auth: h.auth });
    const session = await api.createSession({ directory: dir });
    await api.prompt(session.id, { id: "msg_t1", text: "go" });
    // The last session leaves while the turn runs: the server stays.
    expect(await releaseLease("machine", "s1", { dir })).toBe(false);
    const stop = watchServers({ dir, everyMs: 100 });
    try {
      await new Promise((r) => setTimeout(r, 400));
      expect(isPidAlive(h.record.pid)).toBe(true);
      await api.interrupt(session.id);
      expect(await dead(h.record.pid)).toBe(true);
    } finally {
      stop();
    }
  });

  test("costs a directory read when there is no server, and a server a live session holds is left alone", async () => {
    const stopNone = watchServers({ dir: path.join(dir, "nothing-here"), everyMs: 50 });
    await new Promise((r) => setTimeout(r, 150));
    stopNone();
    const h = await ensureServer({ ...opts("machine"), lease: { id: "live" } });
    started.add(h.record.pid);
    const stop = watchServers({ dir, everyMs: 100 });
    await new Promise((r) => setTimeout(r, 400));
    stop();
    expect(isPidAlive(h.record.pid)).toBe(true);
  });

  test("the pids of the servers are the ones their records name", async () => {
    const a = await ensureServer({ ...opts("machine"), lease: { id: "a" } });
    const b = await ensureServer({ ...opts(serveKey("alpha")), lease: { id: "b" } });
    started.add(a.record.pid); started.add(b.record.pid);
    expect(serverPids(dir).sort()).toEqual([a.record.pid, b.record.pid].sort());
    expect(serverPids(path.join(dir, "no-such"))).toEqual([]);
  });

  test("a file of another kind among the records, even one listed before the server's, does not hide a server from the kill list", async () => {
    const h = await ensure("machine");
    // Names that end in .json and are no server's key: the cards ledger used to be one, and a name no key can have threw out of the whole loop.
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `${i % 2 ? "Form" : "form"}-cards-${i}.json`), "{}");
    fs.mkdirSync(path.join(dir, "cards"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cards", "forms.json"), "{}");
    expect(serverPids(dir)).toEqual([h.record.pid]);
    // The sweep goes through the same names: it stops the one server nobody holds a lease on, and nothing else is touched.
    expect(await sweepServers({ dir })).toEqual(["machine"]);
  });
});
