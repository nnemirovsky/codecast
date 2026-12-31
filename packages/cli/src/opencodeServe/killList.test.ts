// What stopping a stuck host kills: its whole tree, except an OpenCode server it started again and what runs under it.
import { describe, expect, test } from "bun:test";
import type { ProcRow } from "../processTable.js";
import { hostKillList } from "./killList.js";

const row = (pid: number, ppid: number): ProcRow => ({ pid, ppid, command: "x" });

describe("what a stuck host's stop kills", () => {
  const rows = [row(10, 1), row(11, 10), row(12, 11), row(20, 10), row(21, 20), row(22, 21), row(30, 1), row(31, 30)];

  test("everything under the host when no server is among it", () => {
    expect(hostKillList(rows, 10, []).sort()).toEqual([11, 12, 20, 21, 22]);
  });

  test("not a server the host started again, nor what runs under that server for other sessions", () => {
    expect(hostKillList(rows, 10, [20]).sort()).toEqual([11, 12]);
  });

  test("a server that is not under the host changes nothing, and a host with no tree kills nothing", () => {
    expect(hostKillList(rows, 10, [30]).sort()).toEqual([11, 12, 20, 21, 22]);
    expect(hostKillList(rows, 99, [20])).toEqual([]);
  });
});
