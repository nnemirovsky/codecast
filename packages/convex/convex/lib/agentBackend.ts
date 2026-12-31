import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { asAgentBackends, noTerminalAgents } from "@codecast/shared/contracts";
import { getAuthenticatedUserId } from "../pendingMessages";

/**
 * The backend one agent's new sessions start on. Claude's value stays in `claude_backend` (set before there was a row
 * for each agent), every other agent's lives in `agent_backends`. An agent with no row is refused, so the map never
 * holds a name nothing reads.
 */
export async function saveAgentBackend(ctx: MutationCtx, userId: Id<"users">, agent: string, backend: "sdk" | "tmux") {
  if (!noTerminalAgents().some((row) => row.agent === agent)) throw new Error(`${agent} cannot run without a terminal`);
  if (agent === "claude") {
    await ctx.db.patch(userId, { claude_backend: backend });
    return { agent, backend };
  }
  const user = await ctx.db.get(userId);
  await ctx.db.patch(userId, { agent_backends: { ...asAgentBackends(user?.agent_backends), [agent]: backend } as Record<string, "sdk" | "tmux"> });
  return { agent, backend };
}

export const agentBackendArgs = {
  agent: v.string(),
  backend: v.union(v.literal("sdk"), v.literal("tmux")),
  api_token: v.optional(v.string()),
};

/** The body of users.setAgentBackend, kept here so users.ts stays under its size pin. */
export async function setAgentBackendHandler(ctx: MutationCtx, args: { agent: string; backend: "sdk" | "tmux"; api_token?: string }) {
  const userId = args.api_token ? await getAuthenticatedUserId(ctx, args.api_token) : await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  return await saveAgentBackend(ctx, userId, args.agent, args.backend);
}
