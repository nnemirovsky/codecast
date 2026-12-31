// The calls a no-terminal OpenCode session makes on its server (OpenCode 2.x, under /api). The routes and bodies are
// the ones in OpenCode v2.5.1's packages/protocol/openapi.json; every answer is wrapped in `{data}`. Message BODIES are
// never read here: OpenCode's database stays the source of the transcript, the server gives state, permission
// requests and control.

import { readSse } from "../sse.js";

export interface ServeConn {
  baseUrl: string;
  auth: string;
  fetch?: typeof fetch;
}

/** The server answered, and said no. `tag` is its error tag (`SessionNotFoundError`, ...). */
export class OpencodeApiError extends Error {
  constructor(readonly method: string, readonly path: string, readonly status: number, readonly tag: string, message: string) {
    super(`OpenCode ${method} ${path} answered ${status}${tag ? ` ${tag}` : ""}${message && message !== tag ? `: ${message}` : ""}`);
    this.name = "OpencodeApiError";
  }
}

/** Our own server process is alive and does not answer yet (starting, or a loaded machine). Nothing about the session is over. */
export class OpencodeServerSlowError extends Error {
  readonly slow = true;
}

/** Nothing answered (a dropped connection, a timeout, a refused one): the call may or may not have happened. */
export class OpencodeUnreachableError extends Error {
  constructor(readonly method: string, readonly path: string, cause: unknown) {
    super(`OpenCode ${method} ${path} got no answer (${cause instanceof Error ? cause.name : String(cause)})`);
    this.name = "OpencodeUnreachableError";
  }
}

export type PromptOutcome =
  | { kind: "accepted" }
  /** The server answered with a definite no before it took the message. */
  | { kind: "refused"; status: number; tag: string; message: string }
  /** No answer, or one that does not say (5xx, 409): whether the server took the message is not known. */
  | { kind: "unknown"; why: string };

export type MessageLookup = "found" | "absent" | "unknown";

export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  /** The tool call that asked: its message and part. */
  source?: { type: string; messageID?: string; id?: string };
  message?: string;
}

export interface SessionInfo {
  id: string;
  directory?: string;
  title?: string;
  parentID?: string;
  /** How the last finished run ended (OpenCode records it when the session goes idle). */
  outcome?: "succeeded" | "failed" | "interrupted";
  /** When the latest run started and the last one ended, in milliseconds. */
  busy?: number;
  idle?: number;
}

/** A form OpenCode asks a person to fill (a question to the person, an elicitation): its fields as the server sent them. */
export interface FormInfo { id: string; sessionID: string; title: string; metadata?: Record<string, unknown>; fields: Array<Record<string, unknown>> }

export type FormAnswerValue = string | number | boolean | string[];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function formsOf(data: unknown): FormInfo[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((f): FormInfo[] => (isRecord(f) && typeof f.id === "string" && typeof f.sessionID === "string" && Array.isArray(f.fields)
    ? [{ id: f.id, sessionID: f.sessionID, title: typeof f.title === "string" ? f.title : "", ...(isRecord(f.metadata) ? { metadata: f.metadata } : {}), fields: f.fields.filter(isRecord) }]
    : []));
}

export class OpencodeApi {
  private readonly doFetch: typeof fetch;
  constructor(private readonly conn: ServeConn) {
    this.doFetch = conn.fetch ?? fetch;
  }

  private headers(body: boolean): Record<string, string> {
    return { authorization: this.conn.auth, ...(body ? { "content-type": "application/json" } : {}) };
  }

  /** One call: the parsed JSON answer (null for none), or an OpencodeApiError / OpencodeUnreachableError. */
  async call<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T | null> {
    let resp: Response;
    try {
      resp = await this.doFetch(`${this.conn.baseUrl}${path}`, { method, headers: this.headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new OpencodeUnreachableError(method, path, err);
    }
    if (!resp.ok) {
      const parsed = (await resp.json().catch(() => null)) as { _tag?: string; message?: string } | null;
      throw new OpencodeApiError(method, path, resp.status, parsed?._tag ?? "", parsed?.message ?? "");
    }
    try {
      return resp.status === 204 ? null : ((await resp.json()) as T);
    } catch (err) {
      // The status line said yes and the body did not arrive: the server did what it was asked.
      if (method === "GET") throw new OpencodeUnreachableError(method, path, err);
      return null;
    }
  }

  async info(): Promise<{ version?: string; pid: number }> {
    const r = await this.call<{ version?: string; pid: number }>("GET", "/api/info", undefined, 5000);
    if (!r || typeof r.pid !== "number") throw new OpencodeUnreachableError("GET", "/api/info", "not OpenCode 2.x");
    return r;
  }

  /**
   * Create a session. The id is the caller's: a create whose answer was lost is asked again under the same id and gets the
   * same session (OpenCode returns an existing one unchanged), and can be deleted by it.
   */
  async createSession(body: { id?: string; directory: string; agent?: string; model?: { id: string; providerID: string; variant?: string } }): Promise<SessionInfo> {
    const r = await this.call<{ data?: { id?: string; title?: string; location?: { directory?: string } } }>("POST", "/api/session", {
      ...(body.id ? { id: body.id } : {}),
      location: { directory: body.directory },
      ...(body.agent ? { agent: body.agent } : {}),
      ...(body.model ? { model: body.model } : {}),
    });
    const d = r?.data;
    if (!d || typeof d.id !== "string") throw new OpencodeUnreachableError("POST", "/api/session", "no session id in the answer");
    return { id: d.id, ...(d.location?.directory ? { directory: d.location.directory } : {}), ...(d.title ? { title: d.title } : {}) };
  }

  /** The session, or null when the server does not hold it. */
  async getSession(id: string): Promise<SessionInfo | null> {
    try {
      const r = await this.call<{ data?: { id?: string; parentID?: string; outcome?: string; location?: { directory?: string }; time?: { busy?: number; idle?: number } } }>("GET", `/api/session/${encodeURIComponent(id)}`);
      const d = r?.data;
      if (!d?.id) return null;
      const outcome = d.outcome === "succeeded" || d.outcome === "failed" || d.outcome === "interrupted" ? d.outcome : undefined;
      return {
        id: d.id,
        ...(d.parentID ? { parentID: d.parentID } : {}),
        ...(d.location?.directory ? { directory: d.location.directory } : {}),
        ...(outcome ? { outcome } : {}),
        ...(typeof d.time?.busy === "number" ? { busy: d.time.busy } : {}),
        ...(typeof d.time?.idle === "number" ? { idle: d.time.idle } : {}),
      };
    } catch (err) {
      if (err instanceof OpencodeApiError && err.status === 404) return null;
      throw err;
    }
  }

  async deleteSession(id: string): Promise<void> {
    try { await this.call("DELETE", `/api/session/${encodeURIComponent(id)}`); } catch (err) { if (!(err instanceof OpencodeApiError && err.status === 404)) throw err; }
  }

  /**
   * Send a message under the client's own id. The server reconciles by that id (a second prompt with the same id gets
   * the first one's item, never a second message), and answers once the message is queued, not when the turn ends.
   * `delivery: "queue"`: a message sent during a turn waits for it, as typing into the terminal does.
   */
  async prompt(sessionId: string, body: { id: string; text: string; files?: { uri: string; name?: string }[] }, timeoutMs = 30_000): Promise<PromptOutcome> {
    try {
      await this.call("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { id: body.id, text: body.text, delivery: "queue", ...(body.files?.length ? { files: body.files } : {}) }, timeoutMs);
      return { kind: "accepted" };
    } catch (err) {
      if (err instanceof OpencodeApiError) {
        // 409: the id exists in a state that conflicts. 5xx: the server failed somewhere unknown. Neither says "not taken".
        if (err.status === 409 || err.status >= 500) return { kind: "unknown", why: err.message };
        return { kind: "refused", status: err.status, tag: err.tag, message: err.message };
      }
      return { kind: "unknown", why: (err as Error).message };
    }
  }

  /** Does the server hold this message of the session? */
  async message(sessionId: string, messageId: string): Promise<MessageLookup> {
    try {
      const r = await this.call<{ data?: { id?: string } }>("GET", `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`, undefined, 10_000);
      return r?.data?.id === messageId ? "found" : "unknown";
    } catch (err) {
      if (err instanceof OpencodeApiError && err.status === 404) return err.tag === "SessionNotFoundError" ? "unknown" : "absent";
      return "unknown";
    }
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const r = await this.call<{ interrupted?: boolean }>("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, undefined, 30_000);
    return r?.interrupted === true;
  }

  /** The sessions running a turn on this server. */
  async active(): Promise<Set<string>> {
    const r = await this.call<{ data?: Record<string, unknown> }>("GET", "/api/session/active", undefined, 10_000);
    return new Set(Object.keys(isRecord(r?.data) ? r!.data! : {}));
  }

  /** The permission requests the session is waiting on. The bus event that announces one is ephemeral, so after a gap this is the only source. */
  async permissions(sessionId: string): Promise<PermissionRequest[]> {
    const r = await this.call<{ data?: unknown }>("GET", `/api/session/${encodeURIComponent(sessionId)}/permission`, undefined, 10_000);
    return Array.isArray(r?.data) ? (r!.data as unknown[]).filter((p): p is PermissionRequest => isRecord(p) && typeof p.id === "string" && typeof p.action === "string") : [];
  }

  /** The requests pending in a directory, whichever session asked: how a subagent's request is found when its event was missed. */
  async permissionsAt(directory: string): Promise<PermissionRequest[]> {
    const r = await this.call<{ data?: unknown }>("GET", `/api/permission/request?location%5Bdirectory%5D=${encodeURIComponent(directory)}`, undefined, 10_000);
    return Array.isArray(r?.data) ? (r!.data as unknown[]).filter((p): p is PermissionRequest => isRecord(p) && typeof p.id === "string" && typeof p.action === "string") : [];
  }

  /** Answer a request once. "gone" when the server no longer holds it (answered elsewhere, or the turn ended). */
  async reply(sessionId: string, requestId: string, decision: "once" | "always" | "reject", message?: string): Promise<"replied" | "gone"> {
    try {
      await this.call("POST", `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, { decision, ...(message ? { message } : {}) });
      return "replied";
    } catch (err) {
      if (err instanceof OpencodeApiError && err.status === 404) return "gone";
      throw err;
    }
  }

  /** Replace the environment the session's shell commands run in (what OpenCode's terminal does with its own, before a prompt). */
  async setEnvironment(sessionId: string, variables: Record<string, string>): Promise<void> {
    await this.call("PUT", `/api/session/${encodeURIComponent(sessionId)}/environment`, { variables }, 10_000);
  }

  /** The forms the session is waiting on a person for. Their bus events are ephemeral, so after a gap this is the only source. */
  async forms(sessionId: string): Promise<FormInfo[]> {
    const r = await this.call<{ data?: unknown }>("GET", `/api/session/${encodeURIComponent(sessionId)}/form`, undefined, 10_000);
    return formsOf(r?.data);
  }

  /** The forms pending in a directory, whichever session asked: how a subagent's form is found when its event was missed. */
  async formsAt(directory: string): Promise<FormInfo[]> {
    const r = await this.call<{ data?: unknown }>("GET", `/api/form?location%5Bdirectory%5D=${encodeURIComponent(directory)}`, undefined, 10_000);
    return formsOf(r?.data);
  }

  /** Answer a form once. "gone" when the server no longer holds it, "invalid" (with the server's words) when it did not accept the answer. */
  async formReply(sessionId: string, formId: string, answer: Record<string, FormAnswerValue>): Promise<{ kind: "replied" } | { kind: "gone" } | { kind: "invalid"; message: string }> {
    try {
      await this.call("POST", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`, { answer }, 15_000);
      return { kind: "replied" };
    } catch (err) {
      if (err instanceof OpencodeApiError && (err.status === 404 || err.status === 409)) return { kind: "gone" };
      if (err instanceof OpencodeApiError && err.status >= 400 && err.status < 500) return { kind: "invalid", message: err.message };
      throw err;
    }
  }

  /** Cancel a form, telling its asker why. "gone" when it was settled already. */
  async formCancel(sessionId: string, formId: string, message: string): Promise<"cancelled" | "gone"> {
    try {
      await this.call("DELETE", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}?message=${encodeURIComponent(message)}`, undefined, 15_000);
      return "cancelled";
    } catch (err) {
      if (err instanceof OpencodeApiError && (err.status === 404 || err.status === 409)) return "gone";
      throw err;
    }
  }

  /** The names of the commands registered for a directory (a person's own, and what config adds). */
  async commands(directory: string): Promise<Set<string>> {
    const r = await this.call<{ data?: unknown }>("GET", `/api/command?location%5Bdirectory%5D=${encodeURIComponent(directory)}`, undefined, 10_000);
    return new Set(Array.isArray(r?.data) ? (r!.data as unknown[]).flatMap((c) => (isRecord(c) && typeof c.name === "string" ? [c.name.toLowerCase()] : [])) : []);
  }

  async setModel(sessionId: string, model: { id: string; providerID: string; variant?: string }): Promise<void> {
    await this.call("POST", `/api/session/${encodeURIComponent(sessionId)}/model`, { model });
  }

  async setAgent(sessionId: string, agent: string): Promise<void> {
    await this.call("POST", `/api/session/${encodeURIComponent(sessionId)}/agent`, { agent });
  }

  /** The server's events, decoded: `{type, data}`. Ends when the stream does. */
  async *events(signal: AbortSignal): AsyncGenerator<{ type: string; data: Record<string, unknown> }> {
    const resp = await this.doFetch(`${this.conn.baseUrl}/api/event`, { headers: { authorization: this.conn.auth, accept: "text/event-stream" }, signal });
    if (!resp.ok || !resp.body) throw new OpencodeApiError("GET", "/api/event", resp.status, "", "");
    for await (const frame of readSse(resp.body)) {
      try {
        const e = JSON.parse(frame.data) as { type?: unknown; data?: unknown };
        if (typeof e.type === "string") yield { type: e.type, data: isRecord(e.data) ? e.data : {} };
      } catch {}
    }
  }
}
