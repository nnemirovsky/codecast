// Where one agent's new sessions start (users.setAgentBackend), and the older Claude-only setting older clients still call.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, pinWorld } from "./pinWorld.testkit";

const world = async () => {
  const { t, ids } = await pinWorld([]);
  const saved = () => t.run(async (ctx: any) => { const u = await ctx.db.get(ids.user); return { claude: u.claude_backend, others: u.agent_backends }; });
  return { t, saved };
};

describe("where an agent's new sessions start", () => {
  test("each agent keeps its own value", async () => {
    const { t, saved } = await world();
    await t.mutation(api.users.setAgentBackend, { agent: "opencode", backend: "sdk", api_token: TOKEN });
    await t.mutation(api.users.setAgentBackend, { agent: "claude", backend: "tmux", api_token: TOKEN });
    expect(await saved()).toEqual({ claude: "tmux", others: { opencode: "sdk" } });
  });

  test("the older Claude setting writes the same field and answers as it always did", async () => {
    const { t, saved } = await world();
    await t.mutation(api.users.setAgentBackend, { agent: "opencode", backend: "sdk", api_token: TOKEN });
    expect(await t.mutation(api.users.setClaudeBackend, { backend: "sdk", api_token: TOKEN })).toEqual({ claude_backend: "sdk" });
    expect(await saved()).toEqual({ claude: "sdk", others: { opencode: "sdk" } });
  });

  test("an agent without a row and a caller who is not signed in change nothing", async () => {
    const { t, saved } = await world();
    await expect(t.mutation(api.users.setAgentBackend, { agent: "codex", backend: "sdk", api_token: TOKEN })).rejects.toThrow("codex cannot run without a terminal");
    await expect(t.mutation(api.users.setAgentBackend, { agent: "opencode", backend: "sdk" })).rejects.toThrow("Not authenticated");
    await expect(t.mutation(api.users.setClaudeBackend, { backend: "sdk" })).rejects.toThrow("Not authenticated");
    expect(await saved()).toEqual({ claude: undefined, others: undefined });
  });
});
