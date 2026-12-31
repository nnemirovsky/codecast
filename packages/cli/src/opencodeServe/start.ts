// Starting an OpenCode session without a terminal, from the daemon's start_session. Everything that can go wrong
// here goes wrong BEFORE a message was accepted, so the start can fall back to a terminal and say why. Once the host
// runs the session, a terminal never opens beside it (the backend owns the conversation) and a failure is shown.
//
// Order: choose (the start's own word, else CODECAST_OPENCODE_BACKEND, else the account's setting, else the terminal),
// refuse OpenCode 1.x, bring up (or adopt) the profile's server, create the session there, then hand it to the
// host through the same backend Claude and Grok use. Loaded by dynamic import; the daemon holds one call.

import { asClaudeBackend, DEFAULT_CLAUDE_BACKEND, type ClaudeBackend } from "@codecast/shared/contracts";
import { NO_MEMORY_ENV } from "@codecast/shared/contracts/noMemoryLaunch";
import type { Config } from "../config/types.js";
import type { ClaudeSdkBackend } from "../claudeSdk/backend.js";
import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { OpencodeApi } from "./api.js";
import { opencodeSessionId } from "./ledger.js";
import { serveKey } from "./paths.js";
import { parseOpencodeArgs, serveRefusal } from "./selectors.js";

/** Which backend an OpenCode start uses: the start's own word, the machine's environment, the account's setting, the default. */
export function chooseOpencodeBackend(requested: unknown, env: Record<string, string | undefined>, config: Pick<Config, "agent_backends"> | null | undefined): ClaudeBackend {
  return asClaudeBackend(requested) ?? asClaudeBackend(env.CODECAST_OPENCODE_BACKEND) ?? asClaudeBackend(config?.agent_backends?.opencode) ?? DEFAULT_CLAUDE_BACKEND;
}

export interface StartOpencodeInput {
  backend: Pick<ClaudeSdkBackend, "start" | "stop">;
  conversationId: string;
  cwd: string;
  binary: string;
  /** The argv the terminal launch would use (model, agent, --auto, profile flags). */
  binaryArgs: string[];
  /** The variables the terminal launch line sets that are the conversation's own (stable context, conversation id). The rest of a session's own environment is read here (sessionEnv.launchVars). */
  env: Record<string, string>;
  /** The worktree this start made, if any: its ports reach the session's shell, and its fields go back in the start's answer. */
  worktree?: { worktreeName?: string; worktreeBranch?: string; worktreePath?: string; portIndex?: number } | null;
  /** The agent definition (prompt, tool rules) the start asked for: OpenCode's server applies none, so a start with one runs in the terminal. */
  definition?: { name: string } | null;
  /** What every start does around the host: a start replaces whatever held the conversation (turn claims), and the host is something the machine is busy with. */
  hooks?: { releaseClaims?: () => void; touch?: () => void };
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

/** The start's answer when the session now runs on the server, null when the start belongs to the terminal (chosen, refused or failed before any message). */
export async function tryStartOpencode(o: StartOpencodeInput): Promise<Record<string, unknown> | null> {
  const processEnv = o.processEnv ?? process.env;
  if (chooseOpencodeBackend(o.requested, processEnv, o.config) !== "sdk") return null;
  const tmux = async (why: string): Promise<null> => {
    o.log(`[opencode-serve] ${o.conversationId.slice(0, 12)} starts in tmux: ${why}`, "warn");
    await o.told(o.conversationId, why);
    return null;
  };
  if (o.definition) return tmux(`This session starts from the agent definition "${o.definition.name}", which OpenCode's server does not apply, so it runs in the terminal.`);
  // The start block comes from a plugin inside the server all sessions share, which cannot see one session's flag and would list other sessions to it.
  const noMemory = o.env[NO_MEMORY_ENV] === "1";
  if (noMemory) return tmux("This session runs without memory, which OpenCode's shared server cannot do for one session, so it runs in the terminal.");
  const [{ serveEnvFor }, dialect, { ensureServer, releaseLease }] = await Promise.all([import("./hostSession.js"), import("../opencodeServerDialect.js"), import("./serverProcess.js")]);
  const env = await serveEnvFor(o.profile?.id, processEnv);
  const refusal = serveRefusal(await dialect.readOpencodeVersion(o.binary, env));
  if (refusal) return tmux(`${refusal} The session runs in the terminal.`);
  const key = serveKey(o.profile?.id);
  const lease = `start-${o.conversationId}`;
  // The id is ours: an answer that never came is cleaned up under it, and no empty session is left on the server.
  const id = opencodeSessionId();
  let api: OpencodeApi | null = null;
  let hosted = false;
  try {
    // A start replaces whatever host ran the conversation, on purpose.
    o.hooks?.releaseClaims?.();
    (await import("../accountStartHold.js")).requireNotStopped(o.conversationId);
    const handle = await ensureServer({ key, binary: o.binary, cwd: o.cwd, env, log: o.log, lease: { id: lease }, configContent: async (b, e) => (await dialect.serveConfigContent(b, e)).content });
    api = new OpencodeApi({ baseUrl: handle.baseUrl, auth: handle.auth });
    const parsed = parseOpencodeArgs(o.binaryArgs);
    await api.createSession({ id, directory: o.cwd, ...(parsed.agent ? { agent: parsed.agent } : {}), ...(parsed.model ? { model: parsed.model } : {}) });
    const { launchVars } = await import("./sessionEnv.js");
    const spec: SdkLaunchSpec = {
      agent: "opencode",
      conversationId: o.conversationId,
      sessionId: id,
      resume: true,
      cwd: o.cwd,
      executable: o.binary,
      args: o.binaryArgs,
      env: await launchVars({ cwd: o.cwd, conversationId: o.conversationId, sessionId: id, portIndex: o.worktree?.portIndex, stable: o.env }),
      ...(o.profile ? { opencodeProfile: { id: o.profile.id, ...(o.profile.model ? { model: o.profile.model } : {}) } } : {}),
    };
    hosted = true;
    await o.backend.start(o.conversationId, spec);
    await o.bind(o.conversationId, id, o.cwd);
    o.hooks?.touch?.();
    const w = o.worktree;
    return {
      sdk_session: id, agent_type: "opencode", project_path: o.cwd,
      ...(w ? { worktree_name: w.worktreeName, worktree_branch: w.worktreeBranch, worktree_path: w.worktreePath, port_index: w.portIndex } : {}),
    };
  } catch (err) {
    // Nothing was sent. The host goes first (it would otherwise go on holding the session while the terminal starts its own),
    // then the half-made session, and the terminal starts its own.
    if (hosted) await o.backend.stop(o.conversationId, { forget: true }).catch(() => {});
    if (api) await api.deleteSession(id).catch(() => {});
    if (err instanceof Error && err.message.includes("stopped before it opened")) throw err;
    return tmux(`OpenCode's server could not run this session (${err instanceof Error ? err.message.split("\n")[0] : String(err)}), so it runs in the terminal.`);
  } finally {
    await releaseLease(key, lease, { log: o.log }).catch(() => {});
  }
}
