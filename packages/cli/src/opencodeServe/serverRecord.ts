// The record of one OpenCode server codecast started, and the proof that a process answering on its port is that
// server. A restarted daemon (or a host that restarted) adopts a server only through `proveServer`:
//   1. the recorded pid is alive and started when the record says (a reused pid started later),
//   2. the server on the recorded port answers `GET /api/info` to the password only this machine's file holds,
//   3. and names the same pid.
// Anything less is not ours: nothing is adopted, signalled or stopped on a guess.

import * as fs from "node:fs";
import { atomicWriteFile } from "../atomicWrite.js";
import { isPidAlive } from "../pidAlive.js";
import { processStartOf } from "../processStart.js";
import type { ServePaths } from "./paths.js";

export interface ServeRecord {
  key: string;
  /** The pid the server itself reports (`GET /api/info`), which can differ from the one launched when `opencode` is a wrapper. */
  pid: number;
  /** processStartOf(pid) when the record was written. */
  start: string;
  port: number;
  startedAt: number;
  /** The `opencode` the server was started with, as the caller named it. */
  binary: string;
  version?: string;
  /** The launchd job the server runs as, when it runs as one. */
  launchdLabel?: string;
}

export function readRecord(paths: ServePaths): ServeRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.record, "utf-8")) as Partial<ServeRecord>;
    const ok = raw.key === paths.key && Number.isInteger(raw.pid) && typeof raw.start === "string" && Number.isInteger(raw.port) && typeof raw.startedAt === "number" && typeof raw.binary === "string";
    return ok ? (raw as ServeRecord) : null;
  } catch {
    return null;
  }
}

export function writeRecord(paths: ServePaths, record: ServeRecord): void {
  atomicWriteFile(paths.record, JSON.stringify(record), { mode: 0o600 });
}

export function readPassword(paths: ServePaths): string | null {
  try {
    const text = fs.readFileSync(paths.password, "utf-8").trim();
    return text || null;
  } catch {
    return null;
  }
}

export const USERNAME = "opencode";

export const basicAuth = (password: string): string => `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`;

export type Proof =
  | { kind: "ours"; record: ServeRecord; auth: string }
  /** No record, or its process is gone. */
  | { kind: "none" }
  /** The pid is alive but started after the record was written: another process holds it now. */
  | { kind: "reused" }
  /**
   * The recorded process is alive, started when the record says (so it is the one codecast started), and what answers on
   * its port does not prove to be it: the password is lost or refused, or another pid answers. Nobody can drive it, so it
   * is codecast's to stop before another is started. Whatever else holds the port is never signalled.
   */
  | { kind: "foreign"; why: string }
  /** Our process is alive and does not answer yet (starting, or a loaded machine): neither adopt nor replace it. */
  | { kind: "unreachable"; why: string };

export interface ProofDeps {
  fetch?: typeof fetch;
  alive?: (pid: number) => boolean;
  startOf?: (pid: number) => string | null;
  timeoutMs?: number;
}

/** `GET /api/info` on a server as `auth`: its answer (OpenCode 2.x names its pid and paths), or why not. */
export async function readInfo(fetchFn: typeof fetch, baseUrl: string, auth: string, timeoutMs = 3000): Promise<{ ok: true; pid: number; version?: string } | { ok: false; why: string }> {
  try {
    const resp = await fetchFn(`${baseUrl}/api/info`, { headers: { authorization: auth }, signal: AbortSignal.timeout(timeoutMs) });
    if (resp.status === 401 || resp.status === 403) return { ok: false, why: "refused the password" };
    if (!resp.ok) return { ok: false, why: `answered ${resp.status}` };
    const body = (await resp.json().catch(() => null)) as { pid?: unknown; paths?: unknown; version?: unknown } | null;
    if (!body || typeof body.pid !== "number" || typeof body.paths !== "object" || body.paths === null) return { ok: false, why: "did not answer as OpenCode 2.x" };
    return { ok: true, pid: body.pid, ...(typeof body.version === "string" ? { version: body.version } : {}) };
  } catch (err) {
    return { ok: false, why: `no answer (${(err as Error).name})` };
  }
}

export async function proveServer(paths: ServePaths, deps: ProofDeps = {}): Promise<Proof> {
  const record = readRecord(paths);
  if (!record) return { kind: "none" };
  const alive = deps.alive ?? isPidAlive;
  if (!alive(record.pid)) return { kind: "none" };
  const start = (deps.startOf ?? processStartOf)(record.pid);
  if (start === null) return { kind: "unreachable", why: "could not read when the process started" };
  if (start !== record.start) return { kind: "reused" };
  const password = readPassword(paths);
  if (!password) return { kind: "foreign", why: "this machine holds no password for it" };
  const auth = basicAuth(password);
  const info = await readInfo(deps.fetch ?? fetch, `http://127.0.0.1:${record.port}`, auth, deps.timeoutMs);
  if (!info.ok) return info.why === "refused the password" || info.why.startsWith("did not answer") ? { kind: "foreign", why: info.why } : { kind: "unreachable", why: info.why };
  if (info.pid !== record.pid) return { kind: "foreign", why: "answers with another pid" };
  return { kind: "ours", record, auth };
}
