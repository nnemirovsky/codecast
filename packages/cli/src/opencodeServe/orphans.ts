// What a server does with a run nobody drives. A host that was killed leaves its session active on the server: the run
// goes on, or (more often) waits for an answer to a permission or a form that nobody can give any more. Either keeps the
// server up, and with it the machine's keys, for good. When no host holds a lease:
//   - every active session only waits on a person: it is interrupted and the server stops;
//   - a session that really works is left to finish, for at most ORPHAN_WORK_MS from when it was first seen without a
//     host, then it is interrupted too (a run nobody can read the end of is not worth a server and its keys for ever).

import * as fs from "node:fs";
import { atomicWriteFile } from "../atomicWrite.js";
import type { OpencodeApi } from "./api.js";
import type { ServePaths } from "./paths.js";

/** How long a run nobody drives may go on before it is interrupted: a long turn is hours at most, and nothing waits for its result. */
export const ORPHAN_WORK_MS = 2 * 60 * 60_000;

const seenAt = (paths: ServePaths): number | null => {
  try {
    const at = Number(fs.readFileSync(paths.orphaned, "utf-8"));
    return Number.isFinite(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
};

/** The active sessions that work, as against waiting on a permission or a form, or on a subagent that does. */
async function working(api: OpencodeApi, active: Set<string>): Promise<string[]> {
  const waiting = new Set<string>();
  for (const id of active) {
    const asks = (await api.permissions(id).catch(() => [])).length + (await api.forms(id).catch(() => [])).length;
    if (asks) waiting.add(id);
  }
  // A parent whose subagent waits is idle as far as anyone can tell.
  for (const id of [...waiting]) {
    let at: string | undefined = id;
    for (let depth = 0; at && depth < 6; depth++) {
      at = (await api.getSession(at).catch(() => null))?.parentID;
      if (at) waiting.add(at);
    }
  }
  return [...active].filter((id) => !waiting.has(id));
}

/** "stop": nothing that works is left, the runs were interrupted, the server may go. "wait": a run that works is left alone for now. */
export async function settleOrphans(listed: { api: OpencodeApi; active: Set<string> } | null, paths: ServePaths, opts: { now?: number; orphanMs?: number; log?: (line: string) => void } = {}): Promise<"stop" | "wait"> {
  const now = opts.now ?? Date.now();
  // No list (it could not be read, or the server is too busy to answer) is work of unknown kind: it waits under the bound, and past it nothing is known to interrupt.
  const works = !listed ? ["unknown"] : listed.active.size ? await working(listed.api, listed.active) : [];
  if (works.length) {
    const since = seenAt(paths);
    if (since === null) {
      try { atomicWriteFile(paths.orphaned, String(now), { mode: 0o600 }); } catch {}
      return "wait";
    }
    if (now - since <= (opts.orphanMs ?? ORPHAN_WORK_MS)) return "wait";
    const mins = Math.round((now - since) / 60_000);
    opts.log?.(listed
      ? `[opencode-serve] ${paths.key}: ${works.length} run(s) worked ${mins} min without a host: interrupted, and the server is stopped`
      : `[opencode-serve] ${paths.key}: the server's runs could not be listed for ${mins} min and no host is left: nothing was interrupted, the server is stopped`);
  } else if (listed?.active.size) {
    opts.log?.(`[opencode-serve] ${paths.key}: ${listed.active.size} run(s) only waited on a person and no host is left: interrupted`);
  }
  for (const id of listed?.active ?? []) await listed!.api.interrupt(id).catch(() => false);
  fs.rmSync(paths.orphaned, { force: true });
  return "stop";
}
