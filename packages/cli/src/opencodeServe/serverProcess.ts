// The OpenCode server a profile's no-terminal sessions share: started once per key (`machine`, or one per provider
// profile), outliving the daemon and every host, and stopped when the last session using it leaves.
//
//  - Launched like a Claude SDK host: as a launchd job where there is launchd (a job the daemon's own restart does not
//    take down), else as a detached process. Never a child of the daemon.
//  - 127.0.0.1 only, an OS-chosen port (read from the server's own announce line), and a fresh password written to a
//    0600 file and handed to the child through its environment. It is on no argument list, in no log line, in no record.
//  - Adopted only through proveServer (serverRecord.ts). A server that is not provably ours is never signalled.
//  - A host holds a lease (a file naming its pid and start) for each session it drives. The last lease to go stops the
//    server; a lease whose holder died is swept first.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { acquireFileLock } from "../lockFile.js";
import { LAUNCHD_LABEL_ENV, startLaunchdJobAsync, stopLaunchdJob } from "../launchdJob.js";
import { atomicWriteFile } from "../atomicWrite.js";
import { isPidAlive } from "../pidAlive.js";
import { processStartOf } from "../processStart.js";
import { parseListeningPort } from "../opencodeServer.js";
import { spawnScoped } from "../memoryScope.js";
import { readInfo, proveServer, readRecord, writeRecord, basicAuth, type Proof, type ProofDeps, type ServeRecord } from "./serverRecord.js";
import { isServerKey, servePaths, type ServePaths } from "./paths.js";
import { OpencodeApi, OpencodeServerSlowError } from "./api.js";

export interface ServerHandle {
  record: ServeRecord;
  baseUrl: string;
  /** The `authorization` header value: the one form of the password that leaves this module. */
  auth: string;
}

export interface EnsureOptions {
  key: string;
  /** What to run: the `opencode` the person's PATH finds, or the one they configured. */
  binary: string;
  /** The folder the server runs in. Sessions say where they live in their own create call. */
  cwd: string;
  /** The child's environment before the password: a profile's own (opencodeProfileEnv) or the machine's. */
  env: NodeJS.ProcessEnv;
  dir?: string;
  /** The session this caller drives. Its lease is taken before the server can be judged unused, so a sweep or another
   *  session leaving cannot stop the server between this start and the lease. */
  lease?: { id: string; pid?: number };
  log?: (line: string) => void;
  /** Tests: skip launchd, and stand in the network. */
  noLaunchd?: boolean;
  proof?: ProofDeps;
  startTimeoutMs?: number;
  /** How long a server that is alive and does not answer is waited for. A look asks for a few seconds, so it never holds the key's lock for a minute; a start keeps its long wait. */
  answerWaitMs?: number;
  /** What the child's config gains (serveConfigContent), asked of the dialect module by default. */
  configContent?: (binary: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
}

const START_TIMEOUT_MS = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Remove what a server that is not running left behind. The password goes with it: the next start makes a new one. */
function dropFiles(paths: ServePaths): void {
  for (const f of [paths.record, paths.password, paths.plist, paths.orphaned]) fs.rmSync(f, { force: true });
}

const lockOf = (paths: ServePaths) => acquireFileLock(paths.lock, { waitMs: 90_000, staleMs: 120_000 });

export async function ensureServer(opts: EnsureOptions): Promise<ServerHandle> {
  const paths = servePaths(opts.key, opts.dir);
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const release = await lockOf(paths);
  try {
    const answerBy = Date.now() + (opts.answerWaitMs ?? opts.startTimeoutMs ?? START_TIMEOUT_MS);
    for (;;) {
      const recorded = readRecord(paths) !== null;
      const proof = await proveServer(paths, opts.proof);
      if (proof.kind === "ours") return leased(opts, handleOf(proof));
      // A record whose process is gone is a server that died, not one that was stopped (stopping removes the record).
      if (recorded && (proof.kind === "none" || proof.kind === "reused")) noteDeath(paths);
      if (proof.kind === "unreachable") {
        // Our own process, not answering yet: wait for it. Starting a second one beside it would split the sessions.
        if (Date.now() > answerBy) throw new OpencodeServerSlowError(`the OpenCode server for ${opts.key} is running but does not answer: ${proof.why}`);
        await sleep(500);
        continue;
      }
      if (proof.kind === "foreign") {
        // The process codecast started (its pid and start match the record) cannot be driven: it must not run beside the one started next.
        opts.log?.(`[opencode-serve] ${opts.key}: our own server cannot be reached (${proof.why}); stopping it before starting another`);
        await stopServer(opts.key, { dir: opts.dir, log: opts.log, ...opts.proof });
      }
      dropFiles(paths);
      waitOutDeaths(paths);
      return leased(opts, await startServer(opts, paths));
    }
  } finally {
    release();
  }
}

function leased(opts: EnsureOptions, handle: ServerHandle): ServerHandle {
  if (opts.lease) acquireLease(opts.key, opts.lease.id, { dir: opts.dir, pid: opts.lease.pid });
  return handle;
}

const handleOf = (proof: Extract<Proof, { kind: "ours" }>): ServerHandle => ({ record: proof.record, baseUrl: `http://127.0.0.1:${proof.record.port}`, auth: proof.auth });

async function startServer(opts: EnsureOptions, paths: ServePaths): Promise<ServerHandle> {
  const password = randomBytes(24).toString("base64url");
  atomicWriteFile(paths.password, password, { mode: 0o600 });
  const auth = basicAuth(password);
  const content = await opts.configContent?.(opts.binary, opts.env);
  const env: Record<string, string | undefined> = {
    ...opts.env,
    ...(content !== undefined ? { OPENCODE_CONFIG_CONTENT: content } : {}),
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: password,
    // OpenCode 2.x reads OPENCODE_PASSWORD first: one exported by a login shell would otherwise lock this client out.
    OPENCODE_PASSWORD: password,
  };
  delete env[LAUNCHD_LABEL_ENV];
  const argv = [opts.binary, "serve", "--hostname", "127.0.0.1", "--port", "0"];
  const label = `${paths.label}.${Date.now().toString(36)}`;
  const logFrom = fs.existsSync(paths.log) ? fs.statSync(paths.log).size : 0;
  const viaLaunchd = !opts.noLaunchd && (await startLaunchdJobAsync({ label, argv, plistPath: paths.plist, logPath: paths.log, env }));
  // The plist carried the environment, the password included: it does not stay on disk.
  fs.rmSync(paths.plist, { force: true });
  let childPid: number | undefined;
  if (!viaLaunchd) {
    const fd = fs.openSync(paths.log, "a", 0o600);
    try {
      // A server outlives the host that started it and serves every session of its profile: "shared" leaves the caller's
      // memory scope and puts none of its own around it (memoryScope.ts), so it is never taken down with that host
      // (backend.ts keeps servers out of the list of what a stuck host's stop kills).
      const child = spawnScoped("shared", argv[0]!, argv.slice(1), { cwd: opts.cwd, detached: true, stdio: ["ignore", fd, fd], env: env as NodeJS.ProcessEnv }, (message) => opts.log?.(`[opencode-serve] ${message}`));
      childPid = child.pid;
      child.unref();
      child.on("error", () => {});
    } finally {
      fs.closeSync(fd);
    }
  }
  opts.log?.(`[opencode-serve] started the ${opts.key} server via ${viaLaunchd ? "launchd" : "a detached process"}`);
  const fail = (why: string): never => {
    if (viaLaunchd) stopLaunchdJob(label);
    else if (childPid) try { process.kill(-childPid, "SIGKILL"); } catch { try { process.kill(childPid, "SIGKILL"); } catch {} }
    dropFiles(paths);
    noteDeath(paths);
    let tail = "";
    try { tail = fs.readFileSync(paths.log, "utf-8").slice(logFrom).trim().split("\n").slice(-5).join("\n"); } catch {}
    throw new Error(`the OpenCode server did not start: ${why}${tail ? `\n${tail}` : ""}`);
  };
  const deadline = Date.now() + (opts.startTimeoutMs ?? START_TIMEOUT_MS);
  const doFetch = opts.proof?.fetch ?? fetch;
  let port = 0;
  let why = "it never said it was listening";
  for (; Date.now() < deadline; await sleep(250)) {
    if (!port) {
      let text = "";
      try { text = fs.readFileSync(paths.log, "utf-8").slice(logFrom); } catch {}
      for (const line of text.split("\n")) port = port || (parseListeningPort(line) ?? 0);
    }
    if (!port) continue;
    const info = await readInfo(doFetch, `http://127.0.0.1:${port}`, auth, 2000);
    if (!info.ok) { why = info.why; continue; }
    const start = (opts.proof?.startOf ?? processStartOf)(info.pid);
    if (start === null) { why = "could not read when it started"; continue; }
    const record: ServeRecord = { key: opts.key, pid: info.pid, start, port, startedAt: Date.now(), binary: opts.binary, ...(info.version ? { version: info.version } : {}), ...(viaLaunchd ? { launchdLabel: label } : {}) };
    writeRecord(paths, record);
    return { record, baseUrl: `http://127.0.0.1:${port}`, auth };
  }
  return fail(why);
}

// ── A server that keeps dying ───────────────────────────────────────────────

const DEATH_WINDOW_MS = 10 * 60_000;

function deathsOf(paths: ServePaths, now = Date.now()): number[] {
  try {
    const list = JSON.parse(fs.readFileSync(paths.deaths, "utf-8")) as unknown;
    return Array.isArray(list) ? list.filter((t): t is number => typeof t === "number" && now - t < DEATH_WINDOW_MS) : [];
  } catch {
    return [];
  }
}

function noteDeath(paths: ServePaths): void {
  try { atomicWriteFile(paths.deaths, JSON.stringify([...deathsOf(paths), Date.now()]), { mode: 0o600 }); } catch {}
}

/** The wait before another start, after `n` deaths within ten minutes: none for the first, then 2 s doubling to a minute. */
export const startDelayMs = (n: number): number => (n <= 1 ? 0 : Math.min(2000 * 2 ** (n - 2), 60_000));

/**
 * Every host that finds the server dead starts a new one, so one that dies at once would be started again every few
 * seconds by all of them. The deaths are written down under the lock, and a start inside the wait they call for is
 * refused with the time left: the sessions see "not available" and try again later, instead of fighting for a server that cannot stay up.
 */
function waitOutDeaths(paths: ServePaths): void {
  const deaths = deathsOf(paths);
  const left = (deaths[deaths.length - 1] ?? 0) + startDelayMs(deaths.length) - Date.now();
  if (left > 0) throw new Error(`the OpenCode server stopped ${deaths.length} times in ten minutes, and is not started again for ${Math.ceil(left / 1000)} s`);
}

// ── Leases ───────────────────────────────────────────────────────────────────

interface Lease { pid: number; start: string | null; at: number }

const leaseFile = (paths: ServePaths, id: string) => path.join(paths.leases, id.replace(/[^A-Za-z0-9._-]/g, "_"));

/** The calling process holds a session on this server until `releaseLease`. */
export function acquireLease(key: string, id: string, opts: { dir?: string; pid?: number } = {}): void {
  const paths = servePaths(key, opts.dir);
  fs.mkdirSync(paths.leases, { recursive: true, mode: 0o700 });
  const pid = opts.pid ?? process.pid;
  atomicWriteFile(leaseFile(paths, id), JSON.stringify({ pid, start: processStartOf(pid), at: Date.now() } satisfies Lease), { mode: 0o600 });
}

/** The leases whose holder is alive; the others are removed. */
export function liveLeases(key: string, opts: { dir?: string; alive?: (pid: number) => boolean; startOf?: (pid: number) => string | null } = {}): string[] {
  const paths = servePaths(key, opts.dir);
  let names: string[] = [];
  try { names = fs.readdirSync(paths.leases); } catch { return []; }
  const alive = opts.alive ?? isPidAlive;
  const startOf = opts.startOf ?? processStartOf;
  const live: string[] = [];
  for (const name of names) {
    const file = path.join(paths.leases, name);
    let lease: Lease | null = null;
    try { lease = JSON.parse(fs.readFileSync(file, "utf-8")) as Lease; } catch {}
    // A holder that is gone, or whose pid another process has taken since, holds nothing.
    const holds = !!lease && alive(lease.pid) && (lease.start === null || startOf(lease.pid) === lease.start);
    if (holds) live.push(name);
    else fs.rmSync(file, { force: true });
  }
  return live;
}

export interface StopOptions extends ProofDeps {
  dir?: string;
  log?: (line: string) => void;
  /** How long a server gets to leave after SIGTERM before SIGKILL. */
  graceMs?: number;
  /** Tests: the clock, and how long a run nobody drives may go on (orphans.ts). */
  now?: number;
  orphanMs?: number;
}

/** Stop the key's server if it is provably ours (its pid and start match the record), whatever answers on its port. */
export async function stopServer(key: string, opts: StopOptions = {}): Promise<"stopped" | "not ours" | "none" | "unreadable"> {
  const paths = servePaths(key, opts.dir);
  const record = readRecord(paths);
  if (!record) { dropFiles(paths); return "none"; }
  const alive = opts.alive ?? isPidAlive;
  const start = alive(record.pid) ? (opts.startOf ?? processStartOf)(record.pid) : null;
  if (start === null && !alive(record.pid)) {
    dropFiles(paths);
    if (record.launchdLabel) stopLaunchdJob(record.launchdLabel);
    return "none";
  }
  // Alive, and when it started cannot be read: not known to be ours, not known to be a stranger. Its record stays.
  if (start === null) return "unreadable";
  if (start !== record.start) { dropFiles(paths); return "not ours"; }
  try { process.kill(record.pid, "SIGTERM"); } catch {}
  const until = Date.now() + (opts.graceMs ?? 5000);
  while (alive(record.pid) && Date.now() < until) await sleep(100);
  if (alive(record.pid)) try { process.kill(record.pid, "SIGKILL"); } catch {}
  if (record.launchdLabel) stopLaunchdJob(record.launchdLabel);
  dropFiles(paths);
  opts.log?.(`[opencode-serve] stopped the ${key} server`);
  return "stopped";
}

/** The session is done with the server: drop its lease, and stop the server when no live session is left on it. */
export async function releaseLease(key: string, id: string, opts: StopOptions = {}): Promise<boolean> {
  const paths = servePaths(key, opts.dir);
  fs.rmSync(leaseFile(paths, id), { force: true });
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const release = await lockOf(paths);
  try {
    if (liveLeases(key, opts).length) {
      fs.rmSync(paths.orphaned, { force: true }); // a host is back: a later run without one starts its own bound
      return false;
    }
    // No session is left. A turn may still run (a host that died mid-turn), and one that only waits on a person never ends:
    // orphans.ts leaves a working one for a bounded time and interrupts the rest.
    const proof = await proveServer(paths, opts);
    // Ours and too busy to answer is not an empty server: a turn may run in it. A list that cannot be had is the same. Both are work of unknown kind, under the bound.
    if (proof.kind === "ours" || proof.kind === "unreachable") {
      let listed: { api: OpencodeApi; active: Set<string> } | null = null;
      if (proof.kind === "ours") {
        const api = new OpencodeApi({ baseUrl: `http://127.0.0.1:${proof.record.port}`, auth: proof.auth, fetch: opts.fetch });
        listed = await api.active().then((active) => ({ api, active }), () => null);
      }
      if ((await (await import("./orphans.js")).settleOrphans(listed, paths, { log: opts.log, now: opts.now, orphanMs: opts.orphanMs })) === "wait") {
        opts.log?.(`[opencode-serve] the ${key} server has no session left but a turn is still running: not stopped`);
        return false;
      }
    }
    await stopServer(key, opts);
    return true;
  } finally {
    release();
  }
}

/** Every server with no live lease is stopped, and records of servers that are gone are removed. */
export async function sweepServers(opts: StopOptions = {}): Promise<string[]> {
  const stopped: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(opts.dir ?? servePaths("machine").dir); } catch { return stopped; }
  for (const name of names) {
    const key = /^(.+)\.json$/.exec(name)?.[1];
    if (!key || !isServerKey(key)) continue;
    try {
      if ((await releaseLease(key, "\0sweep", opts))) stopped.push(key);
    } catch {}
  }
  return stopped;
}

/**
 * The sweep, kept up: once now and then every `everyMs`. A host that crashed or was killed leaves a lease nobody releases,
 * and a server held up by a running turn is not stopped when its last session leaves, so only a later look stops it.
 * Cheap when there is nothing to sweep: one directory read.
 */
export function watchServers(opts: StopOptions & { everyMs?: number } = {}): () => void {
  const tick = () => { void sweepServers(opts).catch(() => {}); };
  tick();
  const timer = setInterval(tick, opts.everyMs ?? 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** The pids of every server this machine runs for sessions without a terminal, as their records name them. */
export function serverPids(dir: string = servePaths("machine").dir): number[] {
  const pids: number[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return pids; }
  // One name that is no server's (a file of some other kind, a record that cannot be read) never ends the list.
  for (const name of names) {
    try {
      const key = /^(.+)\.json$/.exec(name)?.[1];
      const record = key && isServerKey(key) ? readRecord(servePaths(key, dir)) : null;
      if (record) pids.push(record.pid);
    } catch {}
  }
  return pids;
}
