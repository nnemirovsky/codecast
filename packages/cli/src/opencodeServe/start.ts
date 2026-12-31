// Starting an OpenCode session without a terminal, from the daemon's start_session. Everything that can go wrong
// here goes wrong BEFORE a message was accepted, so the start can fall back to a terminal and say why. Once the host
// runs the session, a terminal never opens beside it (the backend owns the conversation) and a failure is shown.
//
// Order: choose (the start's own word, else CODECAST_OPENCODE_BACKEND, else the account's setting, else the terminal),
// refuse OpenCode 1.x, bring up (or adopt) the profile's server, create the session there, then hand it to the
// host through the same backend Claude and Grok use. Loaded by dynamic import; the daemon holds one call.

import { asClaudeBackend, DEFAULT_CLAUDE_BACKEND, type ClaudeBackend } from "@codecast/shared/contracts";
import type { Config } from "../config/types.js";
import type { ClaudeSdkBackend } from "../claudeSdk/backend.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { OpencodeApi } from "./api.js";
import { serveKey } from "./paths.js";
import { parseOpencodeArgs, serveRefusal } from "./selectors.js";

/** Which backend an OpenCode start uses: the start's own word, the machine's environment, the account's setting, the default. */
export function chooseOpencodeBackend(requested: unknown, env: Record<string, string | undefined>, config: Pick<Config, "agent_backends"> | null | undefined): ClaudeBackend {
  return asClaudeBackend(requested) ?? asClaudeBackend(env.CODECAST_OPENCODE_BACKEND) ?? asClaudeBackend(config?.agent_backends?.opencode) ?? DEFAULT_CLAUDE_BACKEND;
}

export interface StartOpencodeInput {
  backend: Pick<ClaudeSdkBackend, "start">;
  conversationId: string;
  cwd: string;
  binary: string;
  /** The argv the terminal launch would use (model, agent, --auto, profile flags). */
  binaryArgs: string[];
  /** The variables the terminal launch line sets. */
  env: Record<string, string>;
  profile?: { id: string; model?: string };
  /** What the start itself asked for (`backend` on start_session), and the config the daemon holds. */
  requested: unknown;
  config: Pick<Config, "agent_backends"> | null | undefined;
  /** Say something on the conversation (a session error banner): why it runs in a terminal. */
  told: (conversationId: string, text: string) => Promise<void> | void;
  /** Bind the new session to its conversation, as every start does. */
  bind: (conversationId: string, sessionId: string, cwd: string) => Promise<void>;
  log: (line: string, level?: "warn") => void;
  processEnv?: NodeJS.ProcessEnv;
}

/** The session's id when it now runs on the server, null when the start belongs to the terminal (chosen, refused or failed before any message). */
export async function tryStartOpencode(o: StartOpencodeInput): Promise<string | null> {
  const processEnv = o.processEnv ?? process.env;
  if (chooseOpencodeBackend(o.requested, processEnv, o.config) !== "sdk") return null;
  const tmux = async (why: string): Promise<null> => {
    o.log(`[opencode-serve] ${o.conversationId.slice(0, 12)} starts in tmux: ${why}`, "warn");
    await o.told(o.conversationId, why);
    return null;
  };
  const [{ serveEnvFor }, dialect, { ensureServer, releaseLease }] = await Promise.all([import("./hostSession.js"), import("../opencodeServerDialect.js"), import("./serverProcess.js")]);
  const env = await serveEnvFor(o.profile?.id, processEnv);
  const refusal = serveRefusal(await dialect.readOpencodeVersion(o.binary, env));
  if (refusal) return tmux(refusal);
  const key = serveKey(o.profile?.id);
  const lease = `start-${o.conversationId}`;
  let created: { api: OpencodeApi; id: string } | null = null;
  try {
    const handle = await ensureServer({ key, binary: o.binary, cwd: o.cwd, env, log: o.log, lease: { id: lease }, configContent: async (b, e) => (await dialect.serveConfigContent(b, e)).content });
    const api = new OpencodeApi({ baseUrl: handle.baseUrl, auth: handle.auth });
    const parsed = parseOpencodeArgs(o.binaryArgs);
    const session = await api.createSession({ directory: o.cwd, ...(parsed.agent ? { agent: parsed.agent } : {}), ...(parsed.model ? { model: parsed.model } : {}) });
    created = { api, id: session.id };
    const spec: SdkLaunchSpec = {
      agent: "opencode",
      conversationId: o.conversationId,
      sessionId: session.id,
      resume: true,
      cwd: o.cwd,
      executable: o.binary,
      args: o.binaryArgs,
      env: o.env,
      ...(o.profile ? { opencodeProfile: { id: o.profile.id, ...(o.profile.model ? { model: o.profile.model } : {}) } } : {}),
    };
    await o.backend.start(o.conversationId, spec);
    await o.bind(o.conversationId, session.id, o.cwd);
    return session.id;
  } catch (err) {
    // Nothing was sent: the half-made session goes, and the terminal starts its own.
    if (created) await created.api.deleteSession(created.id).catch(() => {});
    return tmux(`OpenCode's server could not run this session (${err instanceof Error ? err.message.split("\n")[0] : String(err)}), so it runs in the terminal.`);
  } finally {
    await releaseLease(key, lease, { log: o.log }).catch(() => {});
  }
}
