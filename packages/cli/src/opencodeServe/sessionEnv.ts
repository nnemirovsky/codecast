// The environments of an OpenCode session without a terminal. A terminal session gets, from the line that launches its pane,
// the worktree's ports and identity, the ssh agent, the conversation, a launch token and the cloud flag, all its own. Here
// the tools of every session of a profile run under one server, so none of those can sit in the server's own environment:
// each session is given its own through `PUT /api/session/:id/environment`, which replaces the environment its shell
// commands run in (OpenCode's terminal uploads its own the same way, without the server's password).
//
//   server    what the server process starts with: the profile's (or the machine's) environment, never one session's
//             variables, plus the machine's managed provider keys when it is the machine's own server
//   session   server's, minus the password it holds, plus this session's own variables
//
// Nothing here starts a process.

import { STABLE_ENV_CONVERSATION_ID, STABLE_ENV_EXCLUDE, STABLE_ENV_MODE } from "@codecast/shared/contracts";
import { NO_MEMORY_VARS } from "@codecast/shared/contracts/noMemoryLaunch";

/** The two names OpenCode 2.x reads its server password from. They never reach a session's shell: an agent holding it could answer its own permission requests. */
export const PASSWORD_VARS = ["OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"] as const;

/** The variables that belong to one session: what its launch line would set. */
async function sessionVarNames(): Promise<(name: string) => boolean> {
  const [{ isWorktreeEnvName }, { LAUNCH_TOKEN_VAR, CLOUD_ENV_VAR }] = await Promise.all([import("../worktreeEnv.js"), import("../agentEnv.js")]);
  const fixed = new Set<string>([LAUNCH_TOKEN_VAR, CLOUD_ENV_VAR, "AGENT_RESOURCE_INDEX", STABLE_ENV_CONVERSATION_ID, STABLE_ENV_EXCLUDE, STABLE_ENV_MODE, ...NO_MEMORY_VARS]);
  return (name) => fixed.has(name) || isWorktreeEnvName(name);
}

const without = (env: NodeJS.ProcessEnv, drop: (name: string) => boolean): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !drop(name)));

/** `base` (a host's own process environment, say) as a server may start with it: nothing of any session's. */
export async function serverBase(base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const mine = await sessionVarNames();
  return without(base, (name) => mine(name) || (PASSWORD_VARS as readonly string[]).includes(name));
}

/** The machine's managed provider keys (Settings, provider keys), as the terminal launch sources them from its 0600 file. */
export async function managedKeys(): Promise<Record<string, string>> {
  const [{ providerKeyEnv }, { readProviderKeyStore }, { defaultConfigDir }] = await Promise.all([import("@codecast/shared/contracts"), import("../providerKeyStore.js"), import("../config/configDir.js")]);
  return providerKeyEnv(readProviderKeyStore(defaultConfigDir()));
}

/** What a session's shell commands run in: the server's environment without its password, then this session's own variables. */
export async function sessionEnvironment(serverEnv: NodeJS.ProcessEnv, own: Record<string, string>): Promise<Record<string, string>> {
  const mine = await sessionVarNames();
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(serverEnv)) if (typeof value === "string" && !mine(name) && !(PASSWORD_VARS as readonly string[]).includes(name)) out[name] = value;
  return { ...out, ...own };
}

/** The variables a session's own launch sets, read at its start: the worktree's, the ssh agent, the resource index, the conversation, a launch token, the cloud flag. */
export async function launchVars(o: { cwd: string; conversationId: string; sessionId: string; portIndex?: number; stable: Record<string, string> }): Promise<Record<string, string>> {
  const [{ worktreeEnv }, { hostAgentSocket }, { launchTokenLedger }, { isRemoteDevice }, { LAUNCH_TOKEN_VAR, CLOUD_ENV_VAR }] = await Promise.all([
    import("../worktreeEnv.js"), import("../cloud/agentBridge.js"), import("../launchToken.js"), import("../remote/device.js"), import("../agentEnv.js"),
  ]);
  const sock = hostAgentSocket();
  return {
    ...worktreeEnv(o.cwd),
    ...(sock ? { SSH_AUTH_SOCK: sock } : {}),
    ...(o.portIndex !== undefined ? { AGENT_RESOURCE_INDEX: String(o.portIndex) } : {}),
    ...o.stable,
    [LAUNCH_TOKEN_VAR]: launchTokenLedger().issue(`oc-serve-${o.conversationId.slice(-12)}`, o.sessionId),
    ...(isRemoteDevice() ? { [CLOUD_ENV_VAR]: "1" } : {}),
  };
}
