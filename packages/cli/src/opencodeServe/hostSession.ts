// What the host process builds for an OpenCode session: the session class wired to this machine's server (one per
// provider profile), its environment, its version gate and its store. Loaded by dynamic import by claudeSdk/host.ts, so
// the Claude and Grok hosts never carry any of it.

import type { SdkLaunchSpec } from "../claudeSdk/options.js";
import { agentSpawnPath } from "../agentSpawnPath.js";
import { OpencodeServeSession } from "./session.js";
import { serveDir, serveKey } from "./paths.js";
import { dialectRefusal, serveRefusal } from "./selectors.js";

/**
 * The environment the server runs in: the profile's own (its roots and credentials, nothing of the machine's login) or
 * the machine's, which also holds the machine's managed provider keys (a terminal session without a profile has them
 * sourced from their 0600 file, and the server would otherwise start every turn without them). A profile never meets
 * those keys. Neither carries one session's variables: `base` is whatever process asks, and a host's is not a server's.
 * A key changed while a server runs reaches the server that starts next, once its last session has left.
 */
export async function serveEnvFor(profileId: string | undefined, base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (profileId) {
    const { opencodeProfileEnv } = await import("../opencodeProfileEnv.js");
    return { ...opencodeProfileEnv(profileId, base), PATH: agentSpawnPath() };
  }
  const { serverBase, managedKeys } = await import("./sessionEnv.js");
  return { ...(await serverBase(base)), PATH: agentSpawnPath(base.HOME && `${base.HOME}/.opencode/bin`), ...(await managedKeys()) };
}

/** The OpenCode store that holds the session's messages, read only, for what the server cannot say. */
export async function hasOpencodeMessage(profileId: string | undefined, sessionId: string, messageId: string): Promise<boolean | null> {
  try {
    const [{ opencodeDbPath }, { openOpencodeDb }, profiles] = await Promise.all([import("../opencodeStorage.js"), import("../opencodeStorageQuery.js"), import("../opencodeProfileStores.js")]);
    const db = openOpencodeDb(profileId ? profiles.opencodeProfileDbPath(profileId) : opencodeDbPath());
    if (!db) return null;
    try {
      return db.query("SELECT 1 AS hit FROM session_message WHERE session_id = ? AND id = ? LIMIT 1").get(sessionId, messageId) != null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function opencodeHostSession(spec: SdkLaunchSpec, base: NodeJS.ProcessEnv, log: (line: string) => void): OpencodeServeSession {
  const profileId = spec.opencodeProfile?.id;
  const key = serveKey(profileId);
  // Where this host keeps its server's files, fixed when it starts: a host does not follow a variable that changes under it.
  const dir = serveDir();
  let gated = false;
  return new OpencodeServeSession(spec, {
    log,
    dir,
    server: async (o) => {
      const [{ ensureServer }, dialect] = await Promise.all([import("./serverProcess.js"), import("../opencodeServerDialect.js")]);
      const env = await serveEnvFor(profileId, base);
      const version = await dialect.readOpencodeVersion(spec.executable, env);
      if (!gated) {
        // 2.x only: a 1.x OpenCode runs in the terminal, and a person is told why.
        const refusal = serveRefusal(version);
        if (refusal) throw new Error(`${refusal} This session cannot run until that changes.`);
        gated = true;
      }
      const handle = await ensureServer({
        key, binary: spec.executable, cwd: spec.cwd, env, log, dir, lease: { id: spec.sessionId }, ...(o?.look ? { answerWaitMs: 5_000 } : {}),
        configContent: async (binary, e) => (await dialect.serveConfigContent(binary, e)).content,
      });
      // The server may have started before OpenCode was updated on disk and keeps its old version until its last session leaves.
      const mismatch = dialectRefusal(version, handle.record.version);
      if (mismatch) {
        await (await import("./serverProcess.js")).releaseLease(key, spec.sessionId, { log, dir });
        throw new Error(`${mismatch} This session cannot run until that changes.`);
      }
      return { conn: { baseUrl: handle.baseUrl, auth: handle.auth }, key };
    },
    leave: async () => {
      const { releaseLease } = await import("./serverProcess.js");
      await releaseLease(key, spec.sessionId, { log, dir });
    },
    storeHas: (sessionId, messageId) => hasOpencodeMessage(profileId, sessionId, messageId),
    environment: async () => (await import("./sessionEnv.js")).sessionEnvironment(await serveEnvFor(profileId, base), spec.env),
  });
}
