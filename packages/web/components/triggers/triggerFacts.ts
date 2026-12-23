import { triggerAgentFact, triggerAgentLabel, triggerPinLabel, triggerRunCanWrite, triggerSessionBound } from "@codecast/shared/contracts/triggerAgent";

export { triggerAgentFact };
type AgentFields = Parameters<typeof triggerAgentLabel>[0] & Parameters<typeof triggerSessionBound>[0];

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
