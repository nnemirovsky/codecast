// One OpenCode conversation driven through its profile's `opencode serve`, shaped like GrokAcpSession and
// ClaudeSdkSession so the same host process (claudeSdk/host.ts), socket protocol, daemon client and backend run it.
// Owned by the host; it knows nothing of sockets.
//
// OpenCode's database stays the source of the transcript: the daemon's store watcher syncs a server session exactly
// as it syncs a terminal one. Nothing here reads or forwards message content; it turns the server's facts into what
// codecast tracks: status, the prompts the session is blocked on, turn results and failures.
//
// The server's event stream is volatile (a slow or dropped reader misses events, and permission.asked is ephemeral),
// so every fact is also reconciled by asking: `GET /api/session/active` for whether a turn runs and
// `GET /api/session/:id/permission` for what is waiting.

import { EventEmitter } from "node:events";
import * as crypto from "node:crypto";
import type { SdkActivity, SdkHostStatus, SdkImage, SdkInitInfo, SdkPermissionAnswer, SdkPermissionRequest, SdkTurnError } from "../claudeSdk/protocol.js";
import type { ClaudeSdkSessionEvents } from "../claudeSdk/session.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { OpencodeApi, OpencodeApiError, OpencodeUnreachableError, type PermissionRequest, type ServeConn } from "./api.js";
import { messageIdFor } from "./ledger.js";
import { autoForMode, isRequired, parseModelKey, parseOpencodeArgs, permissionModeFor, unsupportedCommand } from "./selectors.js";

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
  server: () => Promise<ServerAccess>;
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
  /** The server's own commands, by name (tests). */
  commands?: () => Promise<ReadonlySet<string>>;
}

interface Prompt {
  request: SdkPermissionRequest;
  sessionID: string;
}

const errorKind = (status: number | undefined): string => (status === 401 || status === 403 ? "authentication_failed" : status === 429 ? "rate_limit" : status === 402 ? "billing_error" : "error");

const SERVER_STOPPED = "The OpenCode server stopped while this session was working. Send a message to carry on.";

export class OpencodeServeSession extends EventEmitter<ClaudeSdkSessionEvents> {
  readonly sessionId: string;
  private readonly opts: OpencodeSessionOptions;
  private readonly parsed: ReturnType<typeof parseOpencodeArgs>;
  private _status: SdkHostStatus = "starting";
  private _init: SdkInitInfo | null = null;
  private _lastError: SdkTurnError | null = null;
  private _activity: SdkActivity | null = null;
  private readonly prompts = new Map<string, Prompt>();
  /** Requests being answered: a second answer is "not pending", and the request is not shown again meanwhile. */
  private readonly answering = new Set<string>();
  private auto: boolean;
  private running = false;
  private ended = false;
  private stopping: Promise<void> | null = null;
  private server: ServerAccess | null = null;
  private api: OpencodeApi | null = null;
  private readonly abort = new AbortController();
  private drainWaiters: Array<() => void> = [];
  /** Sessions known to be this one's children (a subagent), whose requests are this session's to answer. */
  private readonly family = new Map<string, boolean>();
  private unreachableSince = 0;
  /** Which server this host last spoke to (address and password), to tell a replaced one from the same. */
  private servedBy: string | null = null;
  readonly ready: Promise<SdkInitInfo>;

  constructor(readonly spec: SdkLaunchSpec, opts: OpencodeSessionOptions) {
    super();
    this.opts = opts;
    this.sessionId = spec.sessionId;
    this.parsed = parseOpencodeArgs(spec.args);
    this.auto = this.parsed.auto;
    this.ready = this.boot();
    this.ready.catch((err) => {
      this.log(`did not start: ${(err as Error).message}`);
      this.end((err as Error).message);
    });
  }

  private log(line: string): void {
    this.opts.log?.(`[opencode-serve] ${line}`);
  }

  private async boot(): Promise<SdkInitInfo> {
    const api = await this.live();
    const found = await api.getSession(this.sessionId);
    if (!found) throw new Error(`the OpenCode server does not hold session ${this.sessionId}`);
    const info = await api.info();
    await this.reconcile();
    const init: SdkInitInfo = {
      version: info.version ?? null,
      model: this.parsed.model ? `${this.parsed.model.providerID}/${this.parsed.model.id}` : null,
      permissionMode: permissionModeFor(this.auto),
      accountEmail: null,
      subscriptionType: null,
      slashCommands: [],
    };
    this._init = init;
    // The boundary goes out before the status: the status's snapshot is what ends a start's wait for init.
    this.report({ status: "idle", sessionBoundary: true });
    if (this._status === "starting") this.setStatus(this.running ? "working" : "idle");
    this.emit("init", init);
    void this.watch();
    return init;
  }

  /** The server and a client for it: kept while it answers, asked for again after it stopped answering. */
  private async live(): Promise<OpencodeApi> {
    if (this.api && this.server) return this.api;
    const server = await this.opts.server();
    // Another server than the one this host last spoke to (the old one died and a new one was started for every session
    // of the profile): a turn that ran on the old one is over, and the new one saying "nothing is running" must not read as a success.
    const identity = `${server.conn.baseUrl}|${server.conn.auth}`;
    const replaced = this.servedBy !== null && this.servedBy !== identity;
    this.servedBy = identity;
    this.server = server;
    this.api = new OpencodeApi(server.conn);
    if (replaced && this.running) this.turnEnded({ subtype: "error", isError: true, error: { kind: "error", message: SERVER_STOPPED, at: Date.now() } });
    return this.api;
  }

  private lose(): void {
    this.api = null;
    this.server = null;
  }

  get claudeSessionId(): string { return this.sessionId; }
  get status(): SdkHostStatus { return this._status; }
  get init(): SdkInitInfo | null { return this._init; }
  get lastError(): SdkTurnError | null { return this._lastError; }
  get pending(): SdkPermissionRequest[] { return [...this.prompts.values()].map((p) => p.request); }
  get activity(): SdkActivity | null { return this._activity; }

  private setStatus(next: SdkHostStatus): void {
    if (this._status === next || this._status === "stopped") return;
    this._status = next;
    this.emit("status", next);
  }

  private report(activity: Omit<SdkActivity, "ts" | "permissionMode">): void {
    if (this.prompts.size && activity.status !== "permission_blocked") return;
    const prev = this._activity;
    if (prev && prev.status === activity.status && !activity.turnCompletedAt && !activity.dialog && !activity.sessionBoundary && prev.message === activity.message) return;
    const next: SdkActivity = { ...activity, ts: Math.floor(Date.now() / 1000), permissionMode: permissionModeFor(this.auto) };
    this._activity = next;
    this.emit("activity", next);
  }

  private settleStatus(): void {
    if (this.ended) return this.setStatus("stopped");
    if (this.prompts.size) return this.setStatus("needs_input");
    this.setStatus(this.running ? "working" : this._init ? "idle" : "starting");
  }

  // ── Events and what they may have missed ───────────────────────────────────

  /** Follow the event stream for as long as the session lives; look at what a gap may have cost, each time it opens and on a timer. */
  private async watch(): Promise<void> {
    const every = this.opts.reconcileMs ?? 4000;
    const timer = setInterval(() => void this.reconcile(), every);
    timer.unref?.();
    try {
      while (!this.ended) {
        try {
          const api = await this.live();
          const stream = api.events(this.abort.signal);
          await this.reconcile();
          for await (const event of stream) this.onEvent(event);
        } catch (err) {
          if (this.ended) break;
          if (err instanceof OpencodeUnreachableError || !(err instanceof Error) || (err as Error).name !== "AbortError") this.lose();
        }
        if (this.ended) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    } finally {
      clearInterval(timer);
    }
  }

  private async ours(sessionID: string | undefined): Promise<boolean> {
    if (!sessionID) return false;
    if (sessionID === this.sessionId) return true;
    const known = this.family.get(sessionID);
    if (known !== undefined) return known;
    try {
      let at: string | undefined = sessionID;
      let belongs = false;
      for (let depth = 0; at && depth < 6 && !belongs; depth++) {
        const info = await (await this.live()).getSession(at);
        belongs = info?.parentID === this.sessionId;
        at = info?.parentID;
      }
      this.family.set(sessionID, belongs);
      return belongs;
    } catch {
      return false;
    }
  }

  private onEvent(e: { type: string; data: Record<string, unknown> }): void {
    this.unreachableSince = 0;
    const sid = typeof e.data.sessionID === "string" ? e.data.sessionID : undefined;
    switch (e.type) {
      case "session.execution.started":
        if (sid === this.sessionId) this.turnStarted();
        break;
      case "session.execution.succeeded":
        if (sid === this.sessionId) this.turnEnded({ subtype: "success", isError: false, error: null });
        break;
      case "session.execution.interrupted":
        if (sid === this.sessionId) this.turnEnded({ subtype: "interrupted", isError: false, error: null });
        break;
      case "session.execution.failed": {
        if (sid !== this.sessionId) break;
        const err = (e.data.error ?? {}) as { type?: string; message?: string; status?: number };
        this.turnEnded({ subtype: "error", isError: true, error: { kind: errorKind(err.status), message: err.message || "OpenCode could not finish the turn.", at: Date.now() } });
        break;
      }
      case "permission.asked":
        void this.ours(sid).then((mine) => { if (mine) this.asked(e.data as unknown as PermissionRequest); });
        break;
      case "permission.replied": {
        const id = typeof e.data.requestID === "string" ? e.data.requestID : undefined;
        if (id) this.settled(id, "abort");
        break;
      }
    }
  }

  private turnStarted(): void {
    if (this.running) return;
    this.running = true;
    this.report({ status: "thinking" });
    this.settleStatus();
  }

  private turnEnded(result: { subtype: string; isError: boolean; error: SdkTurnError | null }): void {
    if (!this.running && !result.isError) return;
    this.running = false;
    if (result.error) this._lastError = result.error;
    for (const w of this.drainWaiters.splice(0)) w();
    this.report({ status: "idle", turnCompletedAt: Math.floor(Date.now() / 1000) });
    this.emit("result", { ...result, text: null });
    this.settleStatus();
  }

  /** Look at what the stream may have missed: whether a turn runs, and what is waiting on a person. */
  async reconcile(): Promise<void> {
    if (this.ended) return;
    try {
      const api = await this.live();
      const active = await api.active();
      const runs = active.has(this.sessionId);
      if (runs && !this.running) this.turnStarted();
      else if (!runs && this.running) this.turnEnded({ subtype: "success", isError: false, error: null });
      const asking = new Map<string, PermissionRequest>();
      for (const p of await api.permissions(this.sessionId)) asking.set(p.id, p);
      // A subagent's request is its parent's to answer: found by the directory, since its event may have been missed.
      for (const p of await api.permissionsAt(this.spec.cwd)) if (!asking.has(p.id) && p.sessionID !== this.sessionId && await this.ours(p.sessionID)) asking.set(p.id, p);
      for (const p of asking.values()) if (!this.prompts.has(p.id) && !this.answering.has(p.id)) this.asked(p);
      for (const id of [...this.prompts.keys()]) if (!asking.has(id) && !this.answering.has(id)) this.settled(id, "abort");
      this.unreachableSince = 0;
    } catch (err) {
      if (this.ended) return;
      if (!(err instanceof OpencodeUnreachableError) && !(err instanceof OpencodeApiError)) return;
      this.lose();
      this.unreachableSince ||= Date.now();
      // The server went away under a turn: that turn is over, whatever the events said, and the person is told.
      if (this.running) {
        this.turnEnded({ subtype: "error", isError: true, error: { kind: "error", message: SERVER_STOPPED, at: Date.now() } });
      }
    }
  }

  // ── Permission requests ────────────────────────────────────────────────────

  private asked(p: PermissionRequest): void {
    if (this.prompts.has(p.id) || this.answering.has(p.id)) return;
    // `--auto` is the client's doing in OpenCode 2.x: answer once to what is not marked required.
    if (this.auto && !isRequired(p.metadata)) {
      this.answering.add(p.id);
      void this.reply(p.sessionID, p.id, "once").then((ok) => {
        this.answering.delete(p.id);
        if (!ok && !this.prompts.has(p.id)) this.show(p);
      });
      return;
    }
    this.show(p);
  }

  private show(p: PermissionRequest): void {
    if (this.prompts.has(p.id)) return;
    const input = { ...(p.metadata ?? {}), resources: p.resources };
    const request: SdkPermissionRequest = {
      requestId: p.id,
      toolName: p.action,
      toolUseId: p.source?.id ?? p.id,
      input,
      ...(p.message ? { title: p.message } : {}),
      createdAt: Date.now(),
    };
    this.prompts.set(p.id, { request, sessionID: p.sessionID });
    this.emit("permission", request);
    const what = p.resources[0] ?? "";
    this.report({ status: "permission_blocked", message: what ? `${p.action}: ${what.slice(0, 300)}` : p.action, dialog: true });
    this.settleStatus();
  }

  private settled(id: string, by: "answer" | "abort"): void {
    if (!this.prompts.delete(id)) return;
    this.emit("permission_settled", id, by);
    if (!this.prompts.size && this.running) this.report({ status: "working" });
    this.settleStatus();
  }

  private async reply(sessionID: string, id: string, decision: "once" | "always" | "reject", message?: string): Promise<boolean> {
    try {
      await (await this.live()).reply(sessionID, id, decision, message);
      return true;
    } catch (err) {
      this.log(`could not answer ${id}: ${(err as Error).message}`);
      if (err instanceof OpencodeUnreachableError) this.lose();
      return false;
    }
  }

  annotate(requestId: string, cardId: string): boolean {
    const prompt = this.prompts.get(requestId);
    if (!prompt) return false;
    prompt.request.cardId = cardId;
    return true;
  }

  /** The person's answer. False when it is not pending (answered already, or gone): never sent twice, never sent late. */
  answer(requestId: string, answer: SdkPermissionAnswer): boolean {
    const prompt = this.prompts.get(requestId);
    if (!prompt || this.answering.has(requestId)) return false;
    this.answering.add(requestId);
    const decision = answer.behavior === "allow" ? (answer.updatedPermissions?.length ? "always" : "once") : "reject";
    void (async () => {
      try {
        await (await this.live()).reply(prompt.sessionID, requestId, decision, answer.behavior === "deny" ? answer.message : undefined);
        this.settled(requestId, "answer");
      } catch (err) {
        if (err instanceof OpencodeApiError && err.status === 404) this.settled(requestId, "abort"); // answered elsewhere, or the turn ended
        else {
          // Not delivered: the request is still the server's, so it is shown again from the server's own list.
          this.log(`answer to ${requestId} not delivered: ${(err as Error).message}`);
          if (err instanceof OpencodeUnreachableError) this.lose();
          this.settled(requestId, "abort");
        }
      } finally {
        this.answering.delete(requestId);
      }
    })();
    return true;
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /**
   * Send one message of codecast's (`messageId`). It goes out under an OpenCode id minted once and written down first, so
   * a retry, a restart of this host and a lost answer all name the same message. Three outcomes and no more:
   * taken (returns its id), refused (a definite no: OpencodeRefusedError), unknown (OpencodeSendUnknownError, nothing sent again).
   */
  async sendMessage(messageId: string, text: string, images: SdkImage[] = []): Promise<string> {
    if (this.ended || this.stopping) throw new OpencodeRefusedError("the OpenCode session has stopped");
    await this.ready;
    const custom = await this.opts.commands?.().catch(() => undefined);
    const unsupported = unsupportedCommand(text, custom);
    if (unsupported) throw new OpencodeRefusedError(unsupported);
    const id = messageIdFor(this.sessionId, messageId, this.opts.dir);
    // Settle first whether an earlier try already got it there.
    const earlier = await this.lookup(id);
    if (earlier === "found") return this.taken(id);
    if (earlier === "unknown") throw new OpencodeSendUnknownError("the server and the store do not say whether it has it");
    this._lastError = null;
    const files = images.map((img, i) => ({ uri: `data:${img.mediaType};base64,${img.data}`, name: `image-${i + 1}` }));
    let api: OpencodeApi;
    try { api = await this.live(); } catch (err) { throw new OpencodeRefusedError(`the OpenCode server is not available: ${(err as Error).message}`); }
    const outcome = await api.prompt(this.sessionId, { id, text, files }, this.opts.sendTimeoutMs);
    if (outcome.kind === "accepted") return this.taken(id);
    if (outcome.kind === "refused") throw new OpencodeRefusedError(`OpenCode refused the message: ${outcome.message}`);
    // No answer. The same id is the same message, so the one thing to do is ask whether it got there.
    this.lose();
    const settled = await this.lookup(id);
    if (settled === "found") return this.taken(id);
    throw new OpencodeSendUnknownError(settled === "absent" ? "the server answered the lookup but the send's own answer was lost" : outcome.why);
  }

  /** "found" when the server or the store holds the message, "absent" when the server answered that it does not, else "unknown". */
  private async lookup(id: string): Promise<"found" | "absent" | "unknown"> {
    let verdict: "found" | "absent" | "unknown" = "unknown";
    try {
      verdict = await (await this.live()).message(this.sessionId, id);
    } catch {
      this.lose();
    }
    if (verdict !== "unknown") return verdict;
    const stored = await this.opts.storeHas?.(this.sessionId, id).catch(() => null);
    return stored === true ? "found" : "unknown";
  }

  private taken(id: string): string {
    this.turnStartedByUs();
    return id;
  }

  /** Our message is in: the status says working until the server's own events take over. */
  private turnStartedByUs(): void {
    if (!this.running) this.report({ status: "thinking" });
    this.settleStatus();
  }

  /** The interface the host's other sessions share: the uuid is the message's identity. */
  send(text: string, images?: SdkImage[], uuid: string = crypto.randomUUID()): Promise<string> {
    return this.sendMessage(uuid, text, images);
  }

  // ── Control ────────────────────────────────────────────────────────────────

  /** A real interrupt through the server, then wait until the turn has ended. */
  async interrupt(): Promise<void> {
    if (this.ended) return;
    const drained = new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    try {
      await (await this.live()).interrupt(this.sessionId);
    } catch (err) {
      this.drainWaiters.pop();
      throw err;
    }
    await this.reconcile();
    if (!this.running) { this.drainWaiters.length = 0; return; }
    await Promise.race([drained, new Promise((r) => setTimeout(r, 30_000))]);
  }

  async setModel(model: string | null): Promise<void> {
    const parsed = model ? parseModelKey(model) : null;
    if (!parsed) throw new OpencodeRefusedError(`OpenCode takes a model as provider/model, not "${model ?? ""}"`);
    await (await this.live()).setModel(this.sessionId, parsed);
  }

  async setPermissionMode(mode: string): Promise<void> {
    const next = autoForMode(mode);
    if ("error" in next) throw new OpencodeRefusedError(next.error);
    this.auto = next.auto;
    if (this._init) {
      this._init = { ...this._init, permissionMode: permissionModeFor(this.auto) };
      this.emit("init", this._init);
    }
    if (this.auto) for (const p of [...this.prompts.values()]) if (!isRequired(p.request.input)) this.answer(p.request.requestId, { behavior: "allow" });
    if (this._activity) this.report({ status: this._activity.status, ...(this._activity.message && { message: this._activity.message }) });
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.abort.abort();
    for (const id of [...this.prompts.keys()]) this.settled(id, "abort");
    this.running = false;
    for (const w of this.drainWaiters.splice(0)) w();
    this.setStatus("stopped");
    this.emit("exit", reason);
  }

  /** End the session: interrupt a running turn, leave the server (the last one out stops it), and say so. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      if (this.running && !this.ended) await Promise.race([this.interrupt(), new Promise((r) => setTimeout(r, 10_000))]).catch(() => {});
      this.end("stopped");
      await this.opts.leave?.().catch((err) => this.log(`could not leave the server: ${(err as Error).message}`));
    })();
    return this.stopping;
  }
}
