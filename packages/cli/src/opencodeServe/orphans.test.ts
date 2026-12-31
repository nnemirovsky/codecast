// A host that was killed leaves its session active on the server. A run that waits on a permission or a form that nobody
// can answer would keep the server (and the machine's keys) up for ever; one that really works is left for a bounded time.
// The server is the fake `opencode` as a real detached process: no real OpenCode ran.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPidAlive } from "../pidAlive.js";
import { OpencodeApi } from "./api.js";
import { ORPHAN_WORK_MS } from "./orphans.js";
import { servePaths } from "./paths.js";
import { ensureServer, releaseLease, sweepServers } from "./serverProcess.js";
import { fakeOpencode } from "./testing/shim.js";

let dir: string;
let fake: ReturnType<typeof fakeOpencode>;
const started: number[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-orphans-")); fake = fakeOpencode(); });
afterEach(() => {
  for (const pid of started.splice(0)) try { process.kill(pid, "SIGKILL"); } catch {}
  fake.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

const dead = async (pid: number) => { for (let i = 0; i < 100 && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !isPidAlive(pid); };

/** A server with one session whose host has gone (the lease is released at the end of the setup, as a sweep would find it). */
async function orphaned(text: string) {
  const h = await ensureServer({ key: "machine", binary: fake.binary, cwd: dir, env: { PATH: process.env.PATH }, dir, noLaunchd: true, startTimeoutMs: 30_000, lease: { id: "host" } });
  started.push(h.record.pid);
  const api = new OpencodeApi({ baseUrl: h.baseUrl, auth: h.auth });
  const session = await api.createSession({ directory: dir });
  await api.prompt(session.id, { id: "msg_t1", text });
  return { h, api, session };
}

describe("a run nobody drives", () => {
  test("one that waits on a permission is interrupted, and the server stops", async () => {
    const { h, api, session } = await orphaned("run it [required]");
    for (let i = 0; i < 100 && !(await api.permissions(session.id)).length; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await api.permissions(session.id)).length).toBe(1);
    expect(await releaseLease("machine", "host", { dir })).toBe(true);
    expect(await dead(h.record.pid)).toBe(true);
  });

  test("one that waits on a form is interrupted, and the server stops", async () => {
    const { h, api, session } = await orphaned("ask [form]");
    for (let i = 0; i < 100 && !(await api.forms(session.id)).length; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await api.forms(session.id)).length).toBe(1);
    expect(await sweepServers({ dir })).toEqual([]); // the host's lease is still held, so a sweep leaves it
    expect(await releaseLease("machine", "host", { dir })).toBe(true);
    expect(await dead(h.record.pid)).toBe(true);
  });

  test("one that really works is left alone for a bounded time, and interrupted after it", async () => {
    const { h } = await orphaned("a long job");
    expect(await releaseLease("machine", "host", { dir })).toBe(false);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(fs.existsSync(servePaths("machine", dir).orphaned)).toBe(true);
    // Later, but inside the bound: still left.
    expect(await sweepServers({ dir, now: Date.now() + ORPHAN_WORK_MS - 60_000 })).toEqual([]);
    expect(isPidAlive(h.record.pid)).toBe(true);
    // Past it: interrupted, and the server goes.
    expect(await sweepServers({ dir, now: Date.now() + ORPHAN_WORK_MS + 60_000 })).toEqual(["machine"]);
    expect(await dead(h.record.pid)).toBe(true);
  });

  test("a list of running sessions that cannot be read counts as work: the server is kept for the bound, and goes after it", async () => {
    const failActive = ((url: string | URL | Request, init?: RequestInit) => String(url).includes("/api/session/active") ? Promise.reject(new Error("no answer")) : fetch(url, init)) as typeof fetch;
    // With the list readable this run, which waits on a form nobody can answer, would be interrupted and the server stopped at once.
    const { h, api, session } = await orphaned("ask [form]");
    for (let i = 0; i < 100 && !(await api.forms(session.id)).length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(await releaseLease("machine", "host", { dir, fetch: failActive })).toBe(false);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(fs.existsSync(servePaths("machine", dir).orphaned)).toBe(true);
    expect(await sweepServers({ dir, fetch: failActive, now: Date.now() + ORPHAN_WORK_MS - 60_000 })).toEqual([]);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(await sweepServers({ dir, fetch: failActive, now: Date.now() + ORPHAN_WORK_MS + 60_000 })).toEqual(["machine"]);
    expect(await dead(h.record.pid)).toBe(true);
  });

  test("a server too busy to answer, with a turn in it, is work of unknown kind: kept for the bound, stopped after it", async () => {
    const silent = (async () => { throw new Error("busy"); }) as unknown as typeof fetch;
    const { h } = await orphaned("a long job");
    expect(await releaseLease("machine", "host", { dir, fetch: silent })).toBe(false);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(fs.existsSync(servePaths("machine", dir).orphaned)).toBe(true);
    expect(await sweepServers({ dir, fetch: silent, now: Date.now() + ORPHAN_WORK_MS - 60_000 })).toEqual([]);
    expect(isPidAlive(h.record.pid)).toBe(true);
    expect(await sweepServers({ dir, fetch: silent, now: Date.now() + ORPHAN_WORK_MS + 60_000 })).toEqual(["machine"]);
    expect(await dead(h.record.pid)).toBe(true);
  });

  test("the bound is two hours", () => {
    expect(ORPHAN_WORK_MS).toBe(2 * 60 * 60_000);
  });

  test("a host that comes back starts the bound again", async () => {
    const { h } = await orphaned("a long job");
    expect(await releaseLease("machine", "host", { dir })).toBe(false);
    expect(fs.existsSync(servePaths("machine", dir).orphaned)).toBe(true);
    await ensureServer({ key: "machine", binary: fake.binary, cwd: dir, env: { PATH: process.env.PATH }, dir, noLaunchd: true, startTimeoutMs: 30_000, lease: { id: "host2" } });
    expect(await releaseLease("machine", "other", { dir })).toBe(false);
    expect(fs.existsSync(servePaths("machine", dir).orphaned)).toBe(false);
    expect(isPidAlive(h.record.pid)).toBe(true);
  });
});
