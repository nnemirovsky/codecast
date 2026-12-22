// What a trigger's list row says of who runs it and who pays: the agent when it is not claude, and the pin the way the
// trigger's own page words it ("account work"), or only that there is one on a trigger someone else owns. Nothing for a
// plain claude trigger on the machine's own login, which is most of them.
import { tActive } from "@codecast/shared/i18n";
import { triggerAgentOf, triggerClientOf, triggerPinLabel } from "@codecast/shared/contracts/triggerAgent";

export function triggerRowAgent(t: { agent_type?: string | null; definition?: { agent?: string | null } | null; cc_account?: string | null; claude_profile?: string | null; pinned?: boolean | null }): string | undefined {
  const client = triggerClientOf(triggerAgentOf(t));
  const agent = client && client !== "claude" ? client : undefined;
  const pin = triggerPinLabel(t) ?? (t.pinned ? tActive("Pinned by its owner") : undefined);
  const text = [agent, pin].filter(Boolean).join(" · ");
  return text || undefined;
}
