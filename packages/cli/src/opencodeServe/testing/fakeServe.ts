// A fake `opencode serve` for OpenCode 2.x, a real HTTP + SSE listener on 127.0.0.1, for the tests.
//
// Nothing here ran against a real OpenCode. It is written from OpenCode v2.5.1's source (read, never built or run):
//   - routes, bodies, answers and error tags: packages/protocol/openapi.json
//   - auth (Basic opencode:<password>, 401 UnauthorizedError): packages/server/src/auth.ts
//   - `POST /session/:id/prompt` takes a client message id and the server reconciles it: a second prompt with the same
//     id gets the first one's item back, never a second message (core/src/session/session.ts `admission.reconcile`)
//   - the prompt answers once the message is queued, not when the turn ends (openapi description of the route)
//   - permission.asked / permission.replied are ephemeral bus events, so a reader that missed them lists
//     `GET /api/session/:id/permission` (schema/src/permission.ts)
//   - interrupt answers `{interrupted}`; the turn then ends with session.execution.interrupted
//   - the event stream is volatile: a dropped connection misses events (openapi description of `/api/event`)
// What it does NOT model: models, agents, tools, the store (a test reads `messages`), compaction, forks.

export interface FakeMessage { id: string; sessionID: string; text: string; at: number }
export interface FakePermission { id: string; sessionID: string; action: string; resources: string[]; metadata?: Record<string, unknown>; message?: string }

export interface FakeForm { id: string; sessionID: string; title: string; metadata?: Record<string, unknown>; fields: Array<Record<string, unknown>> }

export interface FakeServeOptions {
  password: string;
  pid?: number;
  version?: string;
  /** Called for every prompt before it is admitted; may return a Response to answer with instead. */
  onPrompt?: (body: { id?: string; text: string }, state: FakeServe) => Response | Promise<Response> | undefined;
}

export interface FakeServe {
  port: number;
  url: string;
  password: string;
  pid: number;
  stop(): void;
  /** Every request, in order: method, path, whether it was authorized, and a copy of its body. */
  requests: { method: string; path: string; authorized: boolean; body?: any }[];
  sessions: Map<string, { id: string; directory: string; parentID?: string; agent?: string; model?: unknown; permissions?: unknown }>;
  messages: FakeMessage[];
  permissions: Map<string, FakePermission>;
  replies: { sessionID: string; requestID: string; decision: string }[];
  running: Set<string>;
  /** Publish an event to every open event stream. */
  publish(type: string, data: Record<string, unknown>): void;
  startTurn(sessionID: string): void;
  endTurn(sessionID: string, how?: "succeeded" | "failed" | "interrupted"): void;
  askPermission(sessionID: string, p: { action: string; resources?: string[]; metadata?: Record<string, unknown> }): FakePermission;
  /** Close every open event stream, as a dropped connection does. */
  dropStreams(): void;
  /** How many event streams are open. */
  streams(): number;
  forms: Map<string, FakeForm>;
  formReplies: { sessionID: string; formID: string; answer: Record<string, unknown> }[];
  formCancels: { sessionID: string; formID: string; message: string | null }[];
  /** The environment each session was given (`PUT /api/session/:id/environment`), in the order uploaded. */
  environments: Map<string, Record<string, string>>;
  environmentUploads: { sessionID: string; variables: Record<string, string> }[];
  /** The names `GET /api/command` lists. */
  commands: string[];
  /** How the last run of each session ended, as `GET /api/session/:id` says it. */
  outcomes: Map<string, "succeeded" | "failed" | "interrupted">;
  /** Answer the next `GET /api/session/active` calls with a 503. */
  failActive: number;
  /** While set, `GET /api/session/active` computes its answer at once and sends it only when this settles: a slow look. */
  holdActive: Promise<void> | null;
  /** While set, `GET /api/session/:id/form` takes its answer at once and sends it only when this settles: a look that is slow after it asked about requests. */
  holdForms: Promise<void> | null;
  /** The next reply to a form is refused with this message (the server's own validation: a count, a range, a pattern). */
  rejectFormReply: string | null;
  /** The next replies to a form are answered with a 503 and change nothing: an answer that did not arrive. */
  failFormReplies: number;
  /** The next cancels of a form are answered with a 503 and change nothing. */
  failFormCancels: number;
  /** The next reads of a session's form list are answered with a 503: a server that cannot be asked whether a form stands. */
  failFormList: number;
  /** The next replies to a form are taken (the form settles) and never answered: an answer that was taken and whose own answer was lost. */
  loseFormReplies: number;
  /** While set, a reply to a form is looked at only once this settles, and a reply to a permission is answered only then (after its event went out): a reply on its way. */
  holdReplies: Promise<void> | null;
  /** True: a prompt is taken but no run starts for it (a server slow to start one, or one that never does). */
  noTurn: boolean;
  /** While true no event reaches any stream: what a slow or dropped reader misses. */
  muted: boolean;
  /** While set, `GET /api/session/:id` answers only once it settles (what a look asks for in the middle of a start). */
  holdSession: Promise<void> | null;
  askForm(sessionID: string, f: { title?: string; fields: Array<Record<string, unknown>>; metadata?: Record<string, unknown> }): FakeForm;
  /** Answer the next prompts by admitting them and then dropping the connection (the answer is lost). */
  loseNextAnswers: number;
  /** Answer the next prompts with a 500 before admitting anything. */
  failNextBefore: number;
  /** Answer the next prompts with this status and the 2.x error tag, admitting nothing. */
  refuseNext?: { status: number; tag: string };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (tag: string, status: number, extra: Record<string, unknown> = {}) => json({ _tag: tag, message: tag, ...extra }, status);

export const QUESTIONS = {
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg_tools", id: "call_question" } },
  fields: [
    { key: "q0", title: "Runtime", description: "Which runtime?", type: "string", options: [{ value: "Bun", label: "Bun", description: "Fast" }, { value: "Node", label: "Node", description: "Stable" }], custom: true },
    { key: "q1", title: "Goals", description: "What matters?", type: "multiselect", options: [{ value: "Fast", label: "Fast", description: "Speed" }], custom: true },
  ] as Array<Record<string, unknown>>,
};

let counter = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${(counter++).toString(36).padStart(4, "0")}`;

export function startFakeServe(opts: FakeServeOptions): FakeServe {
  const busy = new Map<string, number>();
  const idle = new Map<string, number>();
  const sinks = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const state: FakeServe = {
    port: 0, url: "", password: opts.password, pid: opts.pid ?? process.pid,
    stop: () => { state.dropStreams(); server.stop(true); },
    requests: [], sessions: new Map(), messages: [], permissions: new Map(), replies: [], running: new Set(),
    forms: new Map(), formReplies: [], formCancels: [], environments: new Map(), environmentUploads: [], commands: [], outcomes: new Map(), muted: false, failActive: 0, holdActive: null, noTurn: false, rejectFormReply: null, failFormReplies: 0, loseFormReplies: 0, failFormCancels: 0, failFormList: 0, holdForms: null, holdReplies: null, holdSession: null,
    askForm(sessionID, f) {
      const form: FakeForm = { id: nextId("frm"), sessionID, title: f.title ?? "Question", fields: f.fields, metadata: f.metadata ?? { kind: "question" } };
      state.forms.set(form.id, form);
      state.publish("form.created", { form });
      return form;
    },
    publish(type, data) {
      if (state.muted) return;
      const frame = encoder.encode(`data: ${JSON.stringify({ id: nextId("evt"), type, data })}\n\n`);
      for (const s of sinks) try { s.enqueue(frame); } catch {}
    },
    startTurn(sessionID) { state.running.add(sessionID); busy.set(sessionID, Date.now()); state.publish("session.execution.started", { sessionID }); },
    endTurn(sessionID, how = "succeeded") {
      if (!state.running.delete(sessionID)) return;
      idle.set(sessionID, Date.now());
      state.outcomes.set(sessionID, how);
      state.publish(`session.execution.${how}`, { sessionID });
    },
    askPermission(sessionID, p) {
      const request: FakePermission = { id: nextId("per"), sessionID, action: p.action, resources: p.resources ?? [], ...(p.metadata ? { metadata: p.metadata } : {}) };
      state.permissions.set(request.id, request);
      state.publish("permission.asked", { ...request });
      return request;
    },
    dropStreams() { for (const s of sinks) try { s.close(); } catch {} sinks.clear(); },
    streams: () => sinks.size,
    loseNextAnswers: 0,
    failNextBefore: 0,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      const method = req.method;
      let body: any;
      if (method !== "GET" && method !== "HEAD") body = await req.json().catch(() => undefined);
      const authorized = req.headers.get("authorization") === `Basic ${Buffer.from(`opencode:${opts.password}`).toString("base64")}`;
      state.requests.push({ method, path: p + u.search, authorized, ...(body !== undefined ? { body: structuredClone(body) } : {}) });
      if (!authorized) return err("UnauthorizedError", 401);
      if (p === "/global/health") return new Response("<!doctype html><title>OpenCode</title>", { headers: { "content-type": "text/html" } });
      if (p === "/api/info") return json({ version: opts.version ?? "2.5.1", pid: state.pid, hostname: "127.0.0.1", urls: [state.url], paths: { tmp: "/tmp" } });
      if (p === "/api/event") {
        let ctl!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({ start(c) { ctl = c; sinks.add(c); c.enqueue(encoder.encode(": connected\n\n")); }, cancel() { sinks.delete(ctl); } });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (p === "/api/session" && method === "POST") {
        const id = body?.id ?? nextId("ses");
        const existing = state.sessions.get(id);
        if (existing) return json({ data: { id, title: "t", projectID: "prj", location: { directory: existing.directory } } });
        state.sessions.set(id, { id, directory: body?.location?.directory ?? "/server/cwd", parentID: body?.parentID ?? undefined, agent: body?.agent ?? undefined, model: body?.model ?? undefined, permissions: body?.permissions ?? undefined });
        if (body?.parentID) state.publish("session.created", { sessionID: id, parentID: body.parentID });
        return json({ data: { id, title: "t", projectID: "prj", location: { directory: state.sessions.get(id)!.directory } } });
      }
      // Not OpenCode's: what a test running the server in another process reads of what it was asked.
      if (p === "/test/state") return json({ formReplies: state.formReplies, formCancels: state.formCancels, replies: state.replies, prompts: state.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt")).length });
      // Not OpenCode's either: a test running the server in another process sets what it does (the in-process ones set the fields).
      if (p === "/test/set" && method === "POST") {
        for (const k of ["muted", "failFormReplies", "loseFormReplies", "failActive", "failFormCancels", "failFormList", "rejectFormReply"] as const) if (k in (body ?? {})) (state as unknown as Record<string, unknown>)[k] = body[k];
        // `holdRepliesMs`: a reply on its way for that long (a test in another process cannot hold a promise).
        if (typeof body?.holdRepliesMs === "number") state.holdReplies = new Promise<void>((r) => setTimeout(r, body.holdRepliesMs));
        return json({});
      }
      if (p === "/api/command") return json({ location: { directory: "/" }, data: state.commands.map((name) => ({ name })) });
      if (p === "/api/form") return json({ location: { directory: "/" }, data: [...state.forms.values()] });
      if (p === "/api/session/active" && state.failActive > 0) { state.failActive--; return err("ServiceUnavailable", 503); }
      if (p === "/api/session/active" && state.holdActive) {
        const answer = json({ data: Object.fromEntries([...state.running].map((id) => [id, { type: "running" }])) });
        await state.holdActive;
        return answer;
      }
      if (p === "/api/session/active") return json({ data: Object.fromEntries([...state.running].map((id) => [id, { type: "running" }])) });
      if (p === "/api/permission/request") return json({ location: { directory: "/" }, data: [...state.permissions.values()] });
      const m = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(p);
      if (!m) return new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
      const [, sid, rest = ""] = m;
      const session = state.sessions.get(sid);
      if (!session) return err("SessionNotFoundError", 404, { sessionID: sid });
      if (rest === "" && method === "GET") {
        const answer = json({ data: { id: sid, title: "t", projectID: "prj", ...(state.outcomes.has(sid) ? { outcome: state.outcomes.get(sid) } : {}), time: { created: 1, updated: 1, ...(busy.has(sid) ? { busy: busy.get(sid) } : {}), ...(idle.has(sid) ? { idle: idle.get(sid) } : {}) }, ...(session.parentID ? { parentID: session.parentID } : {}), location: { directory: session.directory } } });
        if (state.holdSession) await state.holdSession;
        return answer;
      }
      if (rest === "" && method === "DELETE") { state.sessions.delete(sid); return new Response(null, { status: 204 }); }
      if (rest === "prompt" && method === "POST") {
        const early = opts.onPrompt?.(body, state);
        if (early) return early;
        if (state.refuseNext) { const r = state.refuseNext; state.refuseNext = undefined; return err(r.tag, r.status); }
        if (state.failNextBefore > 0) { state.failNextBefore--; return err("InternalError", 500); }
        const id = body?.id ?? nextId("msg");
        let item = state.messages.find((x) => x.id === id);
        if (!item) {
          item = { id, sessionID: sid, text: body.text, at: Date.now() };
          state.messages.push(item);
          if (body?.resume !== false && !state.noTurn) state.startTurn(sid);
        }
        // What the message says drives the fake (as fakeGrok's does): "[ask]" opens a permission request, "[end]" ends
        // the turn, "[fail]" fails it, "[required]" asks for one a person must answer. Any other turn runs until interrupted.
        if (body.text.includes("[ask]")) setTimeout(() => state.askPermission(sid, { action: "bash", resources: ["rm -rf build"] }), 5);
        if (body.text.includes("[required]")) setTimeout(() => state.askPermission(sid, { action: "external_directory", resources: ["/etc"], metadata: { required: true } }), 5);
        // The question tool's own form, as OpenCode's ACP client tests lay it out (cli-rs/crates/acp/tests/acp/elicitation.rs).
        if (body.text.includes("[form]")) setTimeout(() => state.askForm(sid, QUESTIONS), 5);
        // One free-text question, and one choice that takes words (custom).
        if (body.text.includes("[form-words]")) setTimeout(() => state.askForm(sid, { ...QUESTIONS, fields: [{ key: "q0", title: "Name", description: "What should it be called?", type: "string" }] }), 5);
        // The same two questions, with no place for words.
        if (body.text.includes("[form-pick]")) setTimeout(() => state.askForm(sid, { ...QUESTIONS, fields: QUESTIONS.fields.map((f) => ({ ...f, custom: false })) }), 5);
        if (body.text.includes("[form-custom]")) setTimeout(() => state.askForm(sid, { ...QUESTIONS, fields: [QUESTIONS.fields[0]!] }), 5);
        if (body.text.includes("[end]")) setTimeout(() => state.endTurn(sid), 20);
        if (body.text.includes("[fail]")) setTimeout(() => { state.running.delete(sid); state.publish("session.execution.failed", { sessionID: sid, error: { type: "provider.auth", message: "bad key", status: 401 } }); }, 20);
        const answer = json({ data: { id, sessionID: sid, type: "user", time: { created: item.at }, payload: { text: item.text } } });
        if (state.loseNextAnswers > 0) {
          state.loseNextAnswers--;
          // Admitted, and the answer never comes: the caller's own timeout ends the wait.
          await new Promise<never>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        }
        return answer;
      }
      const msg = /^message\/(.+)$/.exec(rest);
      if (msg && method === "GET") {
        const found = state.messages.find((x) => x.id === msg[1] && x.sessionID === sid);
        return found ? json({ data: { id: found.id, sessionID: sid, type: "user", payload: { text: found.text } } }) : err("MessageNotFoundError", 404);
      }
      if (rest === "interrupt" && method === "POST") {
        const was = state.running.has(sid);
        state.endTurn(sid, "interrupted");
        return json({ interrupted: was });
      }
      if (rest === "environment" && method === "PUT") {
        if (!body || typeof body.variables !== "object") return err("InvalidRequestError", 400);
        state.environments.set(sid, { ...body.variables });
        state.environmentUploads.push({ sessionID: sid, variables: { ...body.variables } });
        return new Response(null, { status: 204 });
      }
      if (rest === "form" && method === "GET") {
        if (state.failFormList > 0) { state.failFormList--; return err("ServiceUnavailable", 503); }
        const answer = json({ data: [...state.forms.values()].filter((x) => x.sessionID === sid) });
        if (state.holdForms) await state.holdForms;
        return answer;
      }
      const formRoute = /^form\/([^/]+)(\/reply)?$/.exec(rest);
      if (formRoute) {
        if (formRoute[2] && method === "POST" && state.holdReplies) await state.holdReplies;
        const form = state.forms.get(formRoute[1]);
        if (!form || form.sessionID !== sid) return err("FormNotFoundError", 404, { formID: formRoute[1] });
        if (formRoute[2] && method === "POST") {
          if (state.failFormReplies > 0) { state.failFormReplies--; return err("ServiceUnavailable", 503); }
          if (state.rejectFormReply) { const message = state.rejectFormReply; state.rejectFormReply = null; return err("FormInvalidAnswerError", 422, { message }); }
          const known = new Set(form.fields.map((f) => f.key));
          const bad = Object.keys(body?.answer ?? {}).find((k) => !known.has(k));
          if (bad) return err("FormInvalidAnswerError", 422, { message: `no field ${bad}` });
          state.forms.delete(form.id);
          state.formReplies.push({ sessionID: sid, formID: form.id, answer: structuredClone(body.answer) });
          state.publish("form.replied", { id: form.id, sessionID: sid, answer: body.answer });
          if (state.loseFormReplies > 0) {
            state.loseFormReplies--;
            await new Promise<never>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted"))));
          }
          return new Response(null, { status: 204 });
        }
        if (!formRoute[2] && method === "DELETE") {
          if (state.failFormCancels > 0) { state.failFormCancels--; return err("ServiceUnavailable", 503); }
          state.forms.delete(form.id);
          state.formCancels.push({ sessionID: sid, formID: form.id, message: u.searchParams.get("message") });
          state.publish("form.cancelled", { id: form.id, sessionID: sid });
          return new Response(null, { status: 204 });
        }
      }
      if (rest === "permission" && method === "GET") return json({ data: [...state.permissions.values()].filter((x) => x.sessionID === sid) });
      const reply = /^permission\/([^/]+)\/reply$/.exec(rest);
      if (reply && method === "POST") {
        const request = state.permissions.get(reply[1]);
        if (!request || request.sessionID !== sid) return err("PermissionNotFoundError", 404, { requestID: reply[1] });
        state.permissions.delete(reply[1]);
        state.replies.push({ sessionID: sid, requestID: reply[1], decision: body.decision });
        state.publish("permission.replied", { sessionID: sid, requestID: reply[1], reply: body.decision });
        if (state.holdReplies) await state.holdReplies;
        return new Response(null, { status: 204 });
      }
      if ((rest === "model" || rest === "agent") && method === "POST") {
        if (rest === "model") session.model = body.model; else session.agent = body.agent;
        return new Response(null, { status: 204 });
      }
      if (rest === "command" && method === "POST") return err("CommandNotFoundError", 404, { command: body?.name });
      return err("NotFound", 404);
    },
  });
  state.port = server.port as number;
  state.url = `http://127.0.0.1:${state.port}`;
  return state;
}
