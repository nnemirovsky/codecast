// The OpenCode 2.x reader over a RECORDED store. `__fixtures__/opencode/session-v2.recorded.json` holds the session
// tables OpenCode 2.6.6 wrote (its own CREATE statements and rows) while a scripted local model answered it: a turn with
// thinking, two tool calls and a failed one, a turn with an edit, then a fork of that session with one turn of its own.
// Only the folder it ran in was replaced. The other 2.x tests write their rows by hand, this one checks the shapes.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { assembleOpencodeSession, resolveOpencodeSessionCwd } from "./opencodeStorage.js";
import { opencodeStoreKind, type OpencodeSql } from "./opencodeStorageQuery.js";
import { parseTranscriptFor } from "./parser.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

type Row = Record<string, string | number | null>;
const recorded = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "__fixtures__/opencode/session-v2.recorded.json"), "utf-8")) as { schema: string[]; rows: Record<string, Row[]> };

const isolated = isolateCodecastDir("cast-test-opencode-recorded-");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc2-recorded-"));
const file = path.join(dir, "opencode.db");
const db = new Database(file);
db.exec("PRAGMA foreign_keys = OFF");
// Tables before their indexes: the fixture keeps the order that needs.
for (const sql of recorded.schema) db.exec(sql);
for (const [table, rows] of Object.entries(recorded.rows)) {
  for (const row of rows) {
    const keys = Object.keys(row);
    db.query(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]!));
  }
}
afterAll(() => {
  db.close();
  isolated.restore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const [original, fork] = recorded.rows.session_v2!.map((s) => String(s.id)) as [string, string];
const read = (id: string) =>
  parseTranscriptFor("opencode", assembleOpencodeSession(id, file)!).map((m) => ({
    role: m.role,
    text: m.content,
    ...(m.thinking ? { thinking: m.thinking } : {}),
    ...(m.toolCalls?.length ? { calls: m.toolCalls.map((c) => c.name) } : {}),
    ...(m.toolResults?.length ? { results: m.toolResults.map((r) => [r.content, r.isError === true]) } : {}),
  }));

const TWO_TURNS = [
  { role: "user", text: "first task: how many lines does note.txt have" },
  {
    role: "assistant", text: "I will look at the file.", thinking: "I should read the file and count its lines.", calls: ["read", "shell"],
    results: [["Read file /work/sample/note.txt, lines 1-3\n1: one\n2: two\n3: three", false], ["3 note.txt\n", false]],
  },
  { role: "assistant", text: "", thinking: "One more check.", calls: ["read"], results: [["File not found: /work/sample/missing.txt", true]] },
  { role: "assistant", text: "The file has three lines." },
  { role: "user", text: "second task: add a fourth line" },
  { role: "assistant", text: "", calls: ["edit"], results: [["Edited note.txt (1 replacement)", false]] },
  { role: "assistant", text: "I added a fourth line.", thinking: "Done." },
];

test("a recorded 2.x session reads as the conversation it was", () => {
  expect(opencodeStoreKind(db as unknown as OpencodeSql)).toBe("v2");
  expect(resolveOpencodeSessionCwd(original, file)).toBe("/work/sample");
  expect(read(original) as unknown).toEqual(TWO_TURNS);
});

test("its fork reads as the copied turns and its own, without OpenCode's fork notice", () => {
  expect(recorded.rows.session_message!.some((m) => m.session_id === fork && String(m.data).includes("<fork-notice>"))).toBe(true);
  expect(read(fork) as unknown).toEqual([...TWO_TURNS, { role: "user", text: "third task: say that this is the fork" }, { role: "assistant", text: "This is the fork." }]);
});
