// Errors and options of the session, kept out of session.ts (which re-exports them) so that file stays under its size cap.
import type { ServeConn } from "./api.js";

/** The server did not say whether it took the message, and no other source does: the message was not sent again. */
export class OpencodeSendUnknownError extends Error {
  readonly unknown = true;
  constructor(why: string) {
    super(`unknown: it is not known whether OpenCode took the message (${why}); it is not sent again until that is known`);
  }
}

/** A definite no: the message was not taken, and sending it again changes nothing. */
export class OpencodeRefusedError extends Error {
  readonly refused = true;
  constructor(message: string) {
    super(message);
  }
}

export interface ServerAccess {
  conn: ServeConn;
  key: string;
}

export interface OpencodeSessionOptions {
  log?: (line: string) => void;
  /** Brings the profile's server up (or adopts it) and says how to reach it. Production: serverProcess.ensureServer. */
  server: (o?: { look?: boolean }) => Promise<ServerAccess>;
  /** The session leaves its server (production: releases the lease, which stops the server when it was the last). */
  leave?: () => Promise<void>;
  /** The OpenCode store, asked when the server cannot say: whether it holds this message. null = cannot be read. */
  storeHas?: (sessionId: string, messageId: string) => Promise<boolean | null>;
  /** The ledger's directory (tests). */
  dir?: string;
  /** Milliseconds between looks at what the event stream may have missed. */
  reconcileMs?: number;
  /** How long a send waits for the server's answer. */
  sendTimeoutMs?: number;
  /** The server's own commands, by name. Default: what the server lists for the session's folder. */
  commands?: () => Promise<ReadonlySet<string>>;
  /** The environment the session's shell commands run in: this session's, without the server's password. Uploaded before each message. */
  environment?: () => Promise<Record<string, string>>;
  /** How long a message the server took may go without any run starting before it is given up on. */
  expectMs?: number;
  /** How long a server that is alive and answers nothing but slowly is waited for, across looks, before it counts as lost. */
  slowMs?: number;
}
