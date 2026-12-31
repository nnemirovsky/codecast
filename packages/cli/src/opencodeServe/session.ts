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
import { OpencodeApi, OpencodeApiError, OpencodeServerSlowError, OpencodeUnreachableError, type FormInfo, type PermissionRequest, type ServeConn, type SessionInfo } from "./api.js";
import { FORM_TOOL, planForm, type FormPlan } from "./forms.js";
import { idTime, messageIdFor } from "./ledger.js";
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

interface Prompt {
  request: SdkPermissionRequest;
  sessionID: string;
  /** When this host learned of it (see `clock`): a look that began earlier does not know about it, and settles nothing of it. */
  at: number;
  /** A form shown as a question: what its answer becomes. */
  form?: Extract<FormPlan, { kind: "ask" }>;
  /** What its card closes with once it is settled (the picks, the words): set only once the server took the answer. */
  said?: string;
  /** What the answer on its way would close the card with. It counts as given only when the server says the form settled, or no longer lists it. */
  sent?: string;
}

const formOf = (v: unknown): FormInfo | null => {
  const r = v as Partial<FormInfo> | null;
  return r && typeof r.id === "string" && typeof r.sessionID === "string" && Array.isArray(r.fields) ? { id: r.id, sessionID: r.sessionID, title: typeof r.title === "string" ? r.title : "", ...(r.metadata && typeof r.metadata === "object" ? { metadata: r.metadata } : {}), fields: r.fields } : null;
};

const errorKind = (status: number | undefined): string => (status === 401 || status === 403 ? "authentication_failed" : status === 429 ? "rate_limit" : status === 402 ? "billing_error" : "error");

const SERVER_STOPPED = "The OpenCode server stopped while this session was working. Send a message to carry on.";
const EXPECT_MS = 20_000;
const SLOW_MS = 5 * 60_000;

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
  /** Forms this host saw settle: never asked about again, whatever an older look lists. */
  private readonly settledForms = new Set<string>();
  private auto: boolean;
  private running = false;
  /** A message the server took, with no run seen for it yet: the session is working on it as far as anyone knows. */
  private expecting: { since: number; busy: number | undefined } | null = null;
  /** When looks began to meet a server that is alive and slow, with no answer between; 0 when the last look was answered. */
  private slowSince = 0;
  /** Has a look read this session's lists of open questions from the server? Until then the host knows of none, and says so (a card is closed by a list that was read). */
  private _listed = false;
  /** A counter of what this host learned and when, so a look at the server is not read against what happened while it asked. */
  private clock = 0;
  private runAt = 0;
  private looking: Promise<void> | null = null;
  private leaving = false;
  private ended = false;
  private stopping: Promise<void> | null = null;
  private leaveDone: Promise<void> | null = null;
  private server: ServerAccess | null = null;
  private api: OpencodeApi | null = null;
  private readonly abort = new AbortController();
  private drainWaiters: Array<() => void> = [];
  /** Sessions known to be this one's children (a subagent), whose requests are this session's to answer. */
  private readonly family = new Map<string, boolean>();
  private unreachableSince = 0;
  /** Sessions whose environment was uploaded, with the server it went to: a new server knows none of them. */
  private readonly environments = new Set<string>();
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
      // The server is left before the host is told to go: its exit comes within a moment of this, and a server
      // nobody uses would stay behind.
      void this.leave().then(() => this.end((err as Error).message));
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
    // The boundary goes out before anything the look finds: a host restarted mid-turn then says "thinking" after it, not idle.
    this.report({ status: "idle", sessionBoundary: true });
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
    if (this._status === "starting") this.setStatus(this.running ? "working" : "idle");
    this.emit("init", init);
    void this.watch();
    return init;
  }

  /** The server and a client for it: kept while it answers, asked for again after it stopped answering. */
  private async live(look = false): Promise<OpencodeApi> {
    if (this.leaving) throw new Error("the OpenCode session is leaving its server");
    if (this.api && this.server) return this.api;
    const server = await this.opts.server(look ? { look: true } : undefined);
    this.slowSince = 0; // the server answered, which ends a stretch of slow answers
    // Another server than the one this host last spoke to (the old one died and a new one was started for every session
    // of the profile): a turn that ran on the old one is over, and the new one saying "nothing is running" must not read as a success.
    const identity = `${server.conn.baseUrl}|${server.conn.auth}`;
    const replaced = this.servedBy !== null && this.servedBy !== identity;
    this.servedBy = identity;
    this.server = server;
    this.api = new OpencodeApi(server.conn);
    if (replaced && (this.running || this.expecting)) this.turnEnded({ subtype: "error", isError: true, error: { kind: "error", message: SERVER_STOPPED, at: Date.now() } });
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
  get listed(): boolean { return this._listed; }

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
    this.setStatus(this.running || this.expecting ? "working" : this._init ? "idle" : "starting");
  }

  // ── Events and what they may have missed ───────────────────────────────────

  /** Follow the event stream for as long as the session lives; look at what a gap may have cost, each time it opens and on a timer. */
  private async watch(): Promise<void> {
    const every = this.opts.reconcileMs ?? 4000;
    const timer = setInterval(() => { if (!this.looking) void this.reconcile(); }, every);
    timer.unref?.();
    try {
      while (!this.ended && !this.leaving) {
        try {
          const api = await this.live();
          const stream = api.events(this.abort.signal);
          await this.reconcile();
          for await (const event of stream) this.onEvent(event);
        } catch (err) {
          if (this.ended || this.leaving) break;
          if (err instanceof OpencodeUnreachableError || !(err instanceof Error) || (err as Error).name !== "AbortError") this.lose();
        }
        if (this.ended || this.leaving) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    } finally {
      clearInterval(timer);
    }
  }

  private tick(): number { return ++this.clock; }

  /** Is this session one of ours (this one, or a subagent under it)? A subagent's environment is uploaded when it is first known. */
  private async ours(sessionID: string | undefined): Promise<boolean> {
    if (!sessionID || sessionID === "global") return false;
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
      if (belongs) void this.uploadEnvironment(sessionID).catch((err) => this.log(`could not set the environment of ${sessionID}: ${(err as Error).message}`));
      return belongs;
    } catch {
      return false;
    }
  }

  /** The environment of a session's shell commands: ours, never the server's own (which holds the server's password and every other session's variables). */
  private async uploadEnvironment(sessionID: string): Promise<void> {
    if (!this.opts.environment) return;
    const key = `${this.servedBy}|${sessionID}`;
    if (this.environments.has(key)) return;
    await (await this.live()).setEnvironment(sessionID, await this.opts.environment());
    this.environments.add(key);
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
      case "session.created":
        // A subagent's session is born without the environment this one was given: it gets it as soon as it is known.
        if (sid && typeof e.data.parentID === "string") void this.ours(sid);
        break;
      case "permission.asked":
        void this.ours(sid).then((mine) => { if (mine) this.asked(e.data as unknown as PermissionRequest); });
        break;
      case "permission.replied": {
        const id = typeof e.data.requestID === "string" ? e.data.requestID : undefined;
        if (id) this.settled(id, "abort");
        break;
      }
      case "form.created": {
        const form = formOf(e.data.form);
        if (form) void this.ours(form.sessionID).then((mine) => { if (mine) this.askedForm(form); });
        break;
      }
      case "form.replied":
      case "form.cancelled": {
        const id = typeof e.data.id === "string" ? e.data.id : undefined;
        if (id) this.settled(id, e.type === "form.replied" ? "answer" : "abort");
        break;
      }
    }
  }

  private turnStarted(): void {
    this.expecting = null;
    if (this.running) return;
    this.running = true;
    this.runAt = this.tick();
    this.report({ status: "thinking" });
    this.settleStatus();
  }

  private turnEnded(result: { subtype: string; isError: boolean; error: SdkTurnError | null }): void {
    if (!this.running && !this.expecting && !result.isError) return;
    this.running = false;
    this.expecting = null;
    this.runAt = this.tick();
    if (result.error) this._lastError = result.error;
    for (const w of this.drainWaiters.splice(0)) w();
    this.report({ status: "idle", turnCompletedAt: Math.floor(Date.now() / 1000) });
    this.emit("result", { ...result, text: null });
    this.settleStatus();
  }

  /** Say something to the person that is not the end of a turn: a banner on the session, nothing else changes. */
  private tell(message: string): void {
    const error: SdkTurnError = { kind: "error", message, at: Date.now() };
    this._lastError = error;
    this.emit("result", { subtype: "error", isError: true, error, text: null });
  }

  /**
   * Look at what the stream may have missed: whether a turn runs, and what is waiting on a person. Looks never overlap.
   * One that fails concludes nothing. What the stream said while a look was asking outranks what the look was told.
   */
  async reconcile(): Promise<void> {
    while (this.looking) await this.looking.catch(() => {});
    if (this.ended || this.leaving) return;
    this.looking = this.look().finally(() => { this.looking = null; });
    await this.looking;
  }

  private async look(): Promise<void> {
    const started = this.clock;
    let api: OpencodeApi;
    try {
      api = await this.live(true);
    } catch (err) {
      // The server could not be brought up (or was replaced): that is the one thing that ends a turn by itself.
      if (this.ended || this.leaving) return;
      // A server that is alive and slow to answer has ended nothing: say nothing, and look again. Not for ever: one that has
      // answered nothing for minutes is as lost as one that cannot be brought up. Any answer starts the count again.
      if (err instanceof OpencodeServerSlowError) {
        this.slowSince ||= Date.now();
        if (Date.now() - this.slowSince <= (this.opts.slowMs ?? SLOW_MS)) return this.log(`the server is slow to answer: ${err.message}`);
      }
      this.lose();
      this.unreachableSince ||= Date.now();
      this.log(`the server is not available: ${(err as Error).message}`);
      if (this.running || this.expecting) this.turnEnded({ subtype: "error", isError: true, error: { kind: "error", message: SERVER_STOPPED, at: Date.now() } });
      return;
    }
    try {
      const active = await api.active();
      this.slowSince = 0;
      const runs = active.has(this.sessionId);
      if (this.runAt <= started) {
        if (runs && !this.running) this.turnStarted();
        else if (!runs && (this.running || this.expecting)) await this.missedEnd(api, started);
      }
      const asking = new Map<string, PermissionRequest>();
      for (const p of await api.permissions(this.sessionId)) asking.set(p.id, p);
      // A subagent's request is its parent's to answer: found by the directory, since its event may have been missed.
      for (const p of await api.permissionsAt(this.spec.cwd)) if (!asking.has(p.id) && p.sessionID !== this.sessionId && await this.ours(p.sessionID)) asking.set(p.id, p);
      const forms = new Map<string, FormInfo>();
      for (const f of await api.forms(this.sessionId)) forms.set(f.id, f);
      for (const f of await api.formsAt(this.spec.cwd)) if (!forms.has(f.id) && f.sessionID !== this.sessionId && await this.ours(f.sessionID)) forms.set(f.id, f);
      for (const p of asking.values()) if (!this.prompts.has(p.id) && !this.answering.has(p.id)) this.asked(p);
      for (const f of forms.values()) if (!this.prompts.has(f.id) && !this.answering.has(f.id)) this.askedForm(f);
      for (const [id, p] of [...this.prompts]) {
        const still = p.form ? forms.has(id) : asking.has(id);
        if (!still && !this.answering.has(id) && p.at <= started) this.settled(id, p.sent ? "answer" : "abort");
      }
      // Only now, with what the lists hold asked about: a state that says the lists were read says what they held.
      if (!this._listed) {
        this._listed = true;
        this.emit("listed");
      }
      this.unreachableSince = 0;
    } catch (err) {
      if (this.ended || this.leaving) return;
      if (!(err instanceof OpencodeUnreachableError) && !(err instanceof OpencodeApiError)) return;
      // One look that failed says nothing about the turn: the next call asks the server again, and finds it, or a new one.
      this.lose();
      this.unreachableSince ||= Date.now();
    }
  }

  /** A turn the events never ended, found by a look: how it ended, when the server can say. */
  private async missedEnd(api: OpencodeApi, started: number): Promise<void> {
    let info: SessionInfo | null = null;
    try { info = await api.getSession(this.sessionId); } catch {}
    // A run that began, or ended, while this asked is newer than what it was told.
    if (this.runAt > started) return;
    if (!this.running && this.expecting) {
      // A message was taken and nothing runs. If a run began after it, that run is over. If none did, the server may not have started
      // it yet: it is waited for, and given up on without a result once it is clear nothing will run.
      // A run began after the message if the session got busy again since it was sent (its own clock, not ours).
      // With no baseline (the session could not be read before the send) only its idle time since then says a run came and went.
      const before = this.expecting.busy;
      const ran = before === undefined ? info?.idle !== undefined && info.idle > this.expecting.since : info?.busy !== undefined && info.busy > before;
      if (!ran) {
        if (Date.now() - this.expecting.since > (this.opts.expectMs ?? EXPECT_MS)) this.idleAgain();
        return;
      }
    }
    // The session's own two clocks, as OpenCode reads them: it runs while it got busy after it last went idle (no idle time yet is
    // "running" too, the first run of a session). Until it has gone idle, its outcome is the run before's, or none.
    const over = info?.busy === undefined ? undefined : info.idle !== undefined && info.idle >= info.busy;
    if (over === false) return;
    const outcome = over ? info?.outcome : undefined;
    if (outcome === "failed") this.turnEnded({ subtype: "error", isError: true, error: { kind: "error", message: "OpenCode could not finish the turn.", at: Date.now() } });
    else if (outcome === "interrupted") this.turnEnded({ subtype: "interrupted", isError: false, error: null });
    else this.turnEnded({ subtype: "success", isError: false, error: null });
  }

  /** A message was taken and no run came of it: the session is idle again, and says so. */
  private idleAgain(): void {
    this.expecting = null;
    this.runAt = this.tick();
    this.report({ status: "idle", turnCompletedAt: Math.floor(Date.now() / 1000) });
    this.settleStatus();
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
    this.open({ request, sessionID: p.sessionID, at: this.tick() }, `${p.action}: ${(p.resources[0] ?? "").slice(0, 300)}`.replace(/: $/, ""));
  }

  private open(prompt: Prompt, message: string): void {
    this.prompts.set(prompt.request.requestId, prompt);
    this.emit("permission", prompt.request);
    this.report({ status: "permission_blocked", message, dialog: true });
    this.settleStatus();
  }

  // ── Questions (forms) ──────────────────────────────────────────────────────

  /** A form on the question card, or cancelled with the reason when it cannot be shown honestly. Auto mode never answers one. */
  private askedForm(f: FormInfo): void {
    if (this.prompts.has(f.id) || this.answering.has(f.id) || this.settledForms.has(f.id)) return;
    const plan = planForm(f);
    if (plan.kind === "cancel") {
      const message = `OpenCode asked "${f.title}", which cannot be answered here: ${plan.why}.`;
      this.answering.add(f.id);
      void (async () => {
        try {
          await (await this.live()).formCancel(f.sessionID, f.id, `${message} Only a new session started in Terminal can answer it.`);
          this.tell(`${message} It was cancelled and OpenCode was told why.`);
        } catch (err) {
          this.log(`could not cancel form ${f.id}: ${(err as Error).message}`);
          if (err instanceof OpencodeUnreachableError) this.lose();
        } finally {
          this.answering.delete(f.id);
        }
      })();
      return;
    }
    const request: SdkPermissionRequest = { requestId: f.id, toolName: FORM_TOOL, toolUseId: f.id, input: plan.input as unknown as Record<string, unknown>, title: f.title, createdAt: Date.now(), ...(plan.words ? { words: true } : {}) };
    this.open({ request, sessionID: f.sessionID, at: this.tick(), form: plan }, plan.input.questions[0]?.question ?? f.title);
  }

  private settled(id: string, by: "answer" | "abort"): void {
    const prompt = this.prompts.get(id);
    const said = prompt?.said ?? prompt?.sent; // what an answer of ours in flight would close it with
    if (!this.prompts.delete(id)) return;
    if (prompt?.form) this.settledForms.add(id); // a look that began before it settled may still list it
    this.emit("permission_settled", id, by, said);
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
    if (prompt.form) return this.answerForm(requestId, prompt, prompt.form, answer);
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

  /**
   * The person's answer to a form: the answer in the form's own types, or a cancel that carries their words. Once. The card
   * says the picks were answered only when the server took them. An answer that did not arrive leaves the question open.
   */
  private answerForm(id: string, prompt: Prompt, plan: NonNullable<Prompt["form"]>, answer: SdkPermissionAnswer): boolean {
    const outcome = plan.answer(answer);
    const said = outcome.said ?? (outcome.kind === "cancel" ? `The question is closed: ${outcome.message}` : "");
    prompt.sent = said;
    void (async () => {
      try {
        const api = await this.live();
        const r: Awaited<ReturnType<OpencodeApi["formReply"]>> = outcome.kind === "cancel" ? { kind: await api.formCancel(prompt.sessionID, id, outcome.message) === "gone" ? "gone" : "replied" } : await api.formReply(prompt.sessionID, id, outcome.answer);
        if (r.kind === "gone") {
          // Settled before the answer got there: its picks are not shown as given, and the person is told, as for a late answer.
          prompt.sent = undefined;
          this.tell(`The question "${prompt.request.title ?? "from OpenCode"}" was no longer open at OpenCode, so your answer was not used.`);
          return this.settled(id, "abort");
        }
        prompt.said = said;
        if (r.kind === "invalid") {
          prompt.said = "The question is closed: OpenCode did not accept the answer";
          await api.formCancel(prompt.sessionID, id, `The answer was not accepted: ${r.message}`).catch(() => {});
          this.tell(`OpenCode did not accept the answer to "${prompt.request.title ?? "its question"}" (${r.message}). The question was cancelled and OpenCode was told why.`);
        }
        this.settled(id, "answer");
      } catch (err) {
        await this.notTaken(id, prompt, err);
      } finally {
        this.answering.delete(id);
      }
    })();
    return true;
  }

  /** An answer whose delivery failed. A reply whose own answer was lost is asked about first: a form the list no longer holds was taken. Otherwise the question stays open. */
  private async notTaken(id: string, prompt: Prompt, err: unknown): Promise<void> {
    this.log(`answer to form ${id} not delivered: ${(err as Error).message}`);
    if (err instanceof OpencodeUnreachableError) this.lose();
    let listed: boolean | null = null;
    try { listed = (await (await this.live()).forms(prompt.sessionID)).some((f) => f.id === id); } catch {}
    if (listed === false) return this.settled(id, "answer");
    if (listed) prompt.sent = undefined; // still there: not taken
    this.tell(`Your answer to "${prompt.request.title ?? "the question"}" did not reach OpenCode. The question is still open: answer it again.`);
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /**
   * Send one message of codecast's (`messageId`). It goes out under an OpenCode id minted once and written down first, so
   * a retry, a restart of this host and a lost answer all name the same message. Three outcomes and no more:
   * taken (returns its id), refused (a definite no: OpencodeRefusedError), unknown (OpencodeSendUnknownError, nothing sent again).
   */
  async sendMessage(messageId: string, text: string, images: SdkImage[] = []): Promise<string> {
    // Nothing of what follows was sent: these are plain errors, which the daemon retries, never refusals.
    if (this.ended || this.stopping || this.leaving) throw new Error("the OpenCode session has stopped, so the message was not sent");
    await this.ready;
    const custom = await this.commandNames();
    const unsupported = unsupportedCommand(text, custom);
    if (unsupported) throw new OpencodeRefusedError(unsupported);
    const id = messageIdFor(this.sessionId, messageId, this.opts.dir);
    // Settle first whether an earlier try already got it there.
    const earlier = await this.lookup(id);
    if (earlier === "found") return this.foundEarlier(id);
    if (earlier === "unknown") throw new OpencodeSendUnknownError("the server and the store do not say whether it has it");
    this._lastError = null;
    const files = images.map((img, i) => ({ uri: `data:${img.mediaType};base64,${img.data}`, name: `image-${i + 1}` }));
    let api: OpencodeApi;
    try {
      api = await this.live();
      await this.uploadEnvironment(this.sessionId);
    } catch (err) {
      throw new Error(`the OpenCode server is not available, so the message was not sent: ${(err as Error).message}`);
    }
    // What the session's last run began at, before anything is sent: a run after that is this message's.
    const before = await api.getSession(this.sessionId).catch(() => null);
    const busy = before ? before.busy ?? -1 : undefined; // unknown stays unknown: never a number that any earlier run is later than
    const outcome = await api.prompt(this.sessionId, { id, text, files }, this.opts.sendTimeoutMs);
    if (outcome.kind === "accepted") return this.taken(id, busy);
    if (outcome.kind === "refused") throw new OpencodeRefusedError(`OpenCode refused the message: ${outcome.message}`);
    // No answer. The same id is the same message, so the one thing to do is ask whether it got there.
    this.lose();
    const settled = await this.lookup(id);
    if (settled === "found") return this.taken(id, busy);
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

  /** The names of the commands the server holds for this folder, or undefined when it did not say: a failed list never blocks a message. */
  private async commandNames(): Promise<ReadonlySet<string> | undefined> {
    if (this.opts.commands) return this.opts.commands().catch(() => undefined);
    try { return await (await this.live()).commands(this.spec.cwd); } catch { return undefined; }
  }

  /**
   * A retry found its message already there. The session is waited on for it only when the server has not run anything
   * since it was minted: a turn long over is not announced again, with a second finished notice.
   */
  private async foundEarlier(id: string): Promise<string> {
    const info = await (await this.live()).getSession(this.sessionId).catch(() => null);
    const at = idTime(id);
    return info?.busy !== undefined && at !== undefined && info.busy >= at ? id : this.taken(id, info ? info.busy ?? -1 : undefined);
  }

  private taken(id: string, busy: number | undefined): string {
    this.turnStartedByUs(busy);
    return id;
  }

  /** Our message is in: the session is working on it until the server's own events, or a later look, say otherwise. */
  private turnStartedByUs(busy: number | undefined): void {
    if (!this.running) {
      this.expecting ??= { since: Date.now(), busy };
      this.runAt = this.tick();
      this.report({ status: "thinking" });
    }
    this.settleStatus();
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
    if (!this.running) {
      this.drainWaiters.length = 0;
      // Interrupted before any run began: the message waits on nothing now.
      if (this.expecting) this.idleAgain();
      return;
    }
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
    if (this.auto) for (const p of [...this.prompts.values()]) if (!p.form && !isRequired(p.request.input)) this.answer(p.request.requestId, { behavior: "allow" });
    if (this._activity) this.report({ status: this._activity.status, ...(this._activity.message && { message: this._activity.message }) });
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.abort.abort();
    for (const id of [...this.prompts.keys()]) this.settled(id, "abort");
    this.running = false;
    this.expecting = null;
    for (const w of this.drainWaiters.splice(0)) w();
    this.setStatus("stopped");
    this.emit("exit", reason);
  }

  /** Leave the server (the last session out stops it), and keep this session from asking for it again. Done before the host is told to go. */
  private leave(): Promise<void> {
    this.leaving = true;
    this.leaveDone ??= (async () => {
      this.abort.abort();
      while (this.looking) await this.looking.catch(() => {});
      await this.opts.leave?.().catch((err) => this.log(`could not leave the server: ${(err as Error).message}`));
    })();
    return this.leaveDone;
  }

  /** End the session: interrupt a running turn, leave the server, and only then say it has ended. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      if ((this.running || this.expecting) && !this.ended) await Promise.race([this.interrupt(), new Promise((r) => setTimeout(r, 10_000))]).catch(() => {});
      await this.leave();
      this.end("stopped");
    })();
    return this.stopping;
  }
}
