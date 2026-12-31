// Which OpenCode message id a message of codecast's went out under. The id is minted once, WRITTEN, and only then sent,
// so a send whose answer was lost, a host that restarted and a daemon that retried all name the same message: the
// server reconciles by that id (a second prompt with the same id is the first one), and the lookup that settles an
// unknown send asks for exactly it. One small file per session (0600), under the server directory.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { atomicWriteFile } from "../atomicWrite.js";
import { serveDir } from "./paths.js";

const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const KEEP = 500;
let lastMs = 0;
let counter = 0;

/** An id of OpenCode's own shape (`<prefix>` + 12 hex of time and a counter + 14 random characters), so the ids keep their order. */
export function opencodeId(prefix: "msg_" | "ses_", now = Date.now()): string {
  if (now !== lastMs) { lastMs = now; counter = 0; }
  counter++;
  const value = BigInt(now) * 0x1000n + BigInt(counter);
  const time = Array.from({ length: 6 }, (_, i) => Number((value >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("");
  return `${prefix}${time}${Array.from(randomBytes(14), (b) => CHARS[b % 62]).join("")}`;
}

/**
 * When an id of `opencodeId` was minted (ms), or undefined for any other id. An id keeps 48 bits of `now * 4096 + counter`, so
 * 36 bits of the time: it repeats every 2.2 years. The time is the latest one not after `now` (and a little room for a clock
 * that is ahead) that has those bits, which is right for any id minted in the last 2.2 years.
 */
export function idTime(id: string, now = Date.now()): number | undefined {
  const hex = /^(?:msg_|ses_)([0-9a-f]{12})/.exec(id)?.[1];
  if (!hex) return undefined;
  const low = Number((BigInt(`0x${hex}`) >> 12n) & 0xfffffffffn);
  const span = 2 ** 36;
  const ceiling = now + 60_000;
  return Math.floor((ceiling - low) / span) * span + low;
}

export const opencodeMessageId = (now = Date.now()): string => opencodeId("msg_", now);
export const opencodeSessionId = (now = Date.now()): string => opencodeId("ses_", now);

const fileOf = (dir: string, sessionId: string) => path.join(dir, "ledgers", `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

function read(file: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** The id `messageId` goes out under: the one it already has, else a new one, written before this returns. */
export function messageIdFor(sessionId: string, messageId: string, dir: string = serveDir()): string {
  const file = fileOf(dir, sessionId);
  const ledger = read(file);
  const known = ledger[messageId];
  if (known) return known;
  const id = opencodeMessageId();
  const keys = Object.keys(ledger);
  for (const old of keys.slice(0, Math.max(0, keys.length + 1 - KEEP))) delete ledger[old];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFile(file, JSON.stringify({ ...ledger, [messageId]: id }), { mode: 0o600 });
  return id;
}

/** The id `messageId` went out under, or undefined when it never got one. */
export function sentAs(sessionId: string, messageId: string, dir: string = serveDir()): string | undefined {
  return read(fileOf(dir, sessionId))[messageId];
}

export function dropLedger(sessionId: string, dir: string = serveDir()): void {
  fs.rmSync(fileOf(dir, sessionId), { force: true });
}
