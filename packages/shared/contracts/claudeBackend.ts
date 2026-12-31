import { AGENT_CLIENTS, LOCAL_AGENT_CLIENTS, type AgentClientId, type AgentNoTerminalTransport, type LocalAgentClientId } from "./agentClients";

// Which backend a session runs in: a tmux pane the daemon types into, or a
// direct host process (docs/architecture/claude-sdk-backend.md): Claude through
// the Agent SDK, Grok over ACP. Pure data, shared by the daemon, Convex and the apps.

export type ClaudeBackend = "tmux" | "sdk";

/** What a new Claude session runs in when neither the person nor the start chose. */
export const DEFAULT_CLAUDE_BACKEND: ClaudeBackend = "tmux";

export const CLAUDE_BACKEND_LABELS: Record<ClaudeBackend, string> = {
  sdk: "No terminal",
  tmux: "Terminal",
};

/** Grok's direct host (grok agent stdio) is offered once its live end-to-end run passes (scripts/grok-direct-e2e.ts). */
export const GROK_DIRECT_BACKEND = true;

/** The conversation agent types (Convex spelling) that can run in a direct host as well as a pane. */
export function hasDirectBackend(agentType: string | null | undefined): boolean {
  return (agentType || "claude_code") === "claude_code" || (GROK_DIRECT_BACKEND && agentType === "grok");
}

export function asClaudeBackend(v: unknown): ClaudeBackend | undefined {
  return v === "sdk" || v === "tmux" ? v : undefined;
}

/** The agents a person can run without a terminal, in picker order, each with the transport it runs on (`sdk`: an agent's
 *  own SDK or protocol host, `server`: the agent's local server). Built from `executionTransports`, so an agent that
 *  gains one gains its Settings row. */
export function noTerminalAgents(): { agent: LocalAgentClientId; transport: AgentNoTerminalTransport; label: string }[] {
  return (Object.keys(LOCAL_AGENT_CLIENTS) as LocalAgentClientId[]).flatMap((agent) => {
    const transport = AGENT_CLIENTS[agent].executionTransports.find((t): t is AgentNoTerminalTransport => t === "sdk" || t === "server");
    return transport ? [{ agent, transport, label: AGENT_CLIENTS[agent].displayName }] : [];
  });
}

/** What each agent but Claude chose, by agent id (`users.agent_backends`, mirrored to the daemon's config). Claude's own
 *  choice stays in `claude_backend`, where it was set before there was a row for each agent. */
export type AgentBackends = Partial<Record<AgentClientId, ClaudeBackend>>;

/** The choices in `v`, keeping only agents that have a no-terminal row (Claude's lives in `claude_backend`, never here)
 *  and values that are valid. Never throws. */
export function asAgentBackends(v: unknown): AgentBackends {
  const out: AgentBackends = {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
  const rows = noTerminalAgents();
  for (const { agent } of rows) {
    if (agent === "claude") continue;
    const value = asClaudeBackend((v as Record<string, unknown>)[agent]);
    if (value) out[agent] = value;
  }
  return out;
}

/** What Settings shows: a row for each agent that can run without a terminal, with what it is set to (the shipped
 *  default for one nobody chose for). The same rows on the web and on the phone. */
export function noTerminalRows(settings: { claude_backend?: unknown; agent_backends?: unknown }): { agent: LocalAgentClientId; label: string; value: ClaudeBackend }[] {
  return noTerminalAgents().map(({ agent, label }) => ({ agent, label, value: agentBackendOf(agent, settings) ?? DEFAULT_CLAUDE_BACKEND }));
}

/** What `agent` is set to run in, or undefined when the person never chose (the shipped default applies). */
export function agentBackendOf(agent: AgentClientId, settings: { claude_backend?: unknown; agent_backends?: unknown }): ClaudeBackend | undefined {
  return agent === "claude" ? asClaudeBackend(settings.claude_backend) : asAgentBackends(settings.agent_backends)[agent];
}
