import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { asAgentBackends, noTerminalAgents } from "@codecast/shared/contracts";
import { getAuthenticatedUserId } from "../pendingMessages";

/**
 * The backend one agent's new sessions start on (users.setAgentBackend, whose body this is, so users.ts stays under its size
 * pin). Claude's value stays in `claude_backend` (set before there was a row for each agent), every other agent's lives in
 * `agent_backends`. An agent with no row is refused, so the map never holds a name nothing reads.
 */
export async function saveAgentBackend(ctx: MutationCtx, args: { agent: string; backend: "sdk" | "tmux"; api_token?: string }) {
  const userId = args.api_token ? await getAuthenticatedUserId(ctx, args.api_token) : await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  const { agent, backend } = args;
  if (!noTerminalAgents().some((row) => row.agent === agent)) throw new Error(`${agent} cannot run without a terminal`);
  if (agent === "claude") {
    await ctx.db.patch(userId, { claude_backend: backend });
    return { agent, backend };
  }
  const user = await ctx.db.get(userId);
  await ctx.db.patch(userId, { agent_backends: { ...asAgentBackends(user?.agent_backends), [agent]: backend } as Record<string, "sdk" | "tmux"> });
  return { agent, backend };
}

/** What the daemon's heartbeat tells it about where new sessions start: Claude's own value (null = the shipped default), and every other agent's by id. */
export const backendSettings = (user: Doc<"users"> | null) => ({ claude_backend: user?.claude_backend ?? null, agent_backends: asAgentBackends(user?.agent_backends) });
