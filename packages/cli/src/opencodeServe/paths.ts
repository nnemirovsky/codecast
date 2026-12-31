// Where the OpenCode servers codecast runs without a terminal keep their files: one set per provider profile under
// ~/.codecast/opencode-serve (mode 0700). `machine` is the machine's own OpenCode login, `p-<id>` a provider profile
// (opencodeProfileLaunch.ts), so one profile's server, password and leases are never the name of another's.

import * as path from "node:path";
import { isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import { defaultConfigDir } from "../config/configDir.js";

export const MACHINE_KEY = "machine";

export const serveDir = (): string => process.env.CODECAST_OPENCODE_SERVE_DIR || path.join(defaultConfigDir(), "opencode-serve");

/** The key of the server for a provider profile (none: the machine's own login). Throws on an id no profile can have. */
export function serveKey(profileId?: string | null): string {
  if (!profileId) return MACHINE_KEY;
  if (!isOpencodeProfileId(profileId)) throw new Error("not an OpenCode profile id");
  return `p-${profileId}`;
}

export interface ServePaths {
  key: string;
  dir: string;
  /** pid, process start, port: what proves a server is ours. No secret. */
  record: string;
  /** The server's password, 0600: the only place it lives besides the child's own environment. */
  password: string;
  log: string;
  plist: string;
  /** One file per live host that has a session on the server. */
  leases: string;
  /** When this key's server died, newest last: how soon a host may start another. */
  deaths: string;
  /** When a run was first seen on this server with no host to read its end (orphans.ts). */
  orphaned: string;
  /** Held while one process starts or stops this key's server. */
  lock: string;
  label: string;
}

const KEY_RE = /^(machine|p-[a-z0-9][a-z0-9._-]{0,40})$/;

/** Is this the key of a server? A name in the folder that is not one (`<name>.json` of another kind of file) is nobody's server. */
export const isServerKey = (key: string): boolean => KEY_RE.test(key);

export function servePaths(key: string, dir: string = serveDir()): ServePaths {
  if (!KEY_RE.test(key)) throw new Error(`not an OpenCode server key: ${key}`);
  return {
    key,
    dir,
    record: path.join(dir, `${key}.json`),
    password: path.join(dir, `${key}.pw`),
    log: path.join(dir, `${key}.log`),
    plist: path.join(dir, `${key}.plist`),
    leases: path.join(dir, `${key}.leases`),
    deaths: path.join(dir, `${key}.deaths`),
    orphaned: path.join(dir, `${key}.orphaned`),
    lock: path.join(dir, `${key}.lock`),
    label: `sh.codecast.opencode-serve.${key}`,
  };
}
