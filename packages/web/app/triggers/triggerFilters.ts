import { triggerAgentOf, triggerClientOf, triggerRunCanWrite } from "@codecast/shared/contracts/triggerAgent";
import { isTriggerFailing } from "../../components/triggerTasks";

// The triggers page's filters: what the filter bar and the overview line set,
// and the one test that drives the list and the rail.

export interface Filters {
  search: string;
  mode: string; // all | apply | propose
  type: string; // all | recurring | once | event
  project: string; // all | <path>
  agent: string; // all | claude | codex
  failing: boolean; // only triggers whose last run failed
}

export const EMPTY_FILTERS: Filters = { search: "", mode: "all", type: "all", project: "all", agent: "all", failing: false };

/** The agents the triggers in the list run, each once, by name: what the agent filter offers. A trigger on a client the
 *  table does not know (a hosted routine) names none. */
export function agentsPresent(tasks: ReadonlyArray<{ agent_type?: string | null; definition?: { agent?: string | null } | null }> | undefined): string[] {
  return [...new Set((tasks ?? []).map((t) => triggerClientOf(triggerAgentOf(t))).filter((a): a is NonNullable<typeof a> => !!a))].sort();
}

export function filtersActive(f: Filters): boolean {
  return f.search.trim() !== "" || f.mode !== "all" || f.type !== "all" || f.project !== "all" || f.agent !== "all" || f.failing;
}

export function matchesFilters(t: any, f: Filters): boolean {
  if (f.failing && !isTriggerFailing(t)) return false;
  if (f.mode !== "all" && (triggerRunCanWrite(t) ? "apply" : "propose") !== f.mode) return false;
  if (f.type !== "all" && t.schedule_type !== f.type) return false;
  if (f.agent !== "all" && (triggerClientOf(triggerAgentOf(t)) ?? triggerAgentOf(t)) !== f.agent) return false;
  if (f.project !== "all" && t.project_path !== f.project) return false;
  const q = f.search.trim().toLowerCase();
  if (q) {
    const hay = `${t.title ?? ""} ${t.display_title ?? ""} ${t.display_summary ?? ""} ${t.prompt ?? ""} ${t.last_run_summary ?? ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}
