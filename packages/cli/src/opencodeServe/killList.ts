// What stopping a stuck host kills. A host that ignores its stop is killed with everything under it, because Claude (with
// its input closed) waits on its background tasks for good. An OpenCode server one host happened to start again is a
// descendant of that host too, but it is shared by every other session of its profile: it, and what it runs for them, are
// never on that list.

import { descendantRows, type ProcRow } from "../processTable.js";

/** The pids under `hostPid` to kill with it: its whole tree, except any server in `servers` and everything under that server. */
export function hostKillList(rows: ProcRow[], hostPid: number, servers: Iterable<number>): number[] {
  const spared = new Set<number>();
  for (const server of servers) {
    spared.add(server);
    for (const row of descendantRows(rows, server)) spared.add(row.pid);
  }
  return descendantRows(rows, hostPid).map((r) => r.pid).filter((pid) => !spared.has(pid));
}
