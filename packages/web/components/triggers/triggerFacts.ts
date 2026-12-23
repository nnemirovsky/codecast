import { triggerAgentLabel, triggerPinLabel, triggerRunCanWrite, triggerSessionBound } from "@codecast/shared/contracts/triggerAgent";

type AgentFields = Parameters<typeof triggerAgentLabel>[0] & Parameters<typeof triggerSessionBound>[0];

/** The agent a trigger's spawned runs start, as its page and its confirm ledger say it, or null when the trigger names
 *  none. A trigger that runs inside a session runs as no definition, so one it names does not make an agent. The pin is
 *  a fact of its own (`triggerPinLabel`). */
export function triggerAgentFact(t: AgentFields): string | null {
  const definition = triggerSessionBound(t) ? undefined : t.agent_definition;
  return t.agent_type || definition ? triggerAgentLabel({ ...t, agent_definition: definition, cc_account: undefined, claude_profile: undefined }) : null;
}

type LedgerRow = AgentFields & Parameters<typeof triggerRunCanWrite>[0] & { schedule_type: string; interval_ms?: number | null; pinned?: boolean; hosted_home?: boolean | null; cc_account?: string | null; claude_profile?: string | null };

/** What a trigger's run, resume and reactivate reviews list (the facts `triggerRunNowLedger` and `triggerArmLedger` read). */
export function triggerLedgerFacts(t: LedgerRow, own: { title: string; cadence: string; project: string | null }) {
  return {
    title: own.title,
    cadence: own.cadence,
    schedule: t.schedule_type,
    intervalMs: t.interval_ms ?? null,
    agent: triggerAgentFact(t),
    pin: triggerPinLabel(t) ?? (t.pinned ? "Pinned by its owner" : null),
    project: own.project,
    applies: triggerRunCanWrite(t),
    hosted: t.hosted_home === true,
  };
}
