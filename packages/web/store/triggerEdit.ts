import type { TriggerScopeFilter } from "@codecast/shared/contracts";
import { restoredSchedule, scheduleRestated } from "@codecast/shared/contracts/triggerAgent";
import { isTriggerEditable } from "../lib/triggerEditable";
import { noticeRestorePaused } from "./triggerRestoreNotice";

/** The fields the triggers page's form edits (agentTasks.webUpdate's args). */
export type TriggerEdit = {
  prompt?: string;
  title?: string;
  mode?: string;
  agent_type?: string;
  /** "" takes the pin off (the server's rule), as it does for the command line. */
  cc_account?: string;
  claude_profile?: string;
  project_path?: string;
  schedule_type?: "once" | "recurring" | "event";
  interval_ms?: number;
  run_at?: number;
  event_filter?: TriggerScopeFilter;
  /** An undo names the time of the edit it takes back. A redo is the same edit sent again, and the action adds it (see runTriggerEdit). */
  restored_at?: number;
};

type TriggerDraft = { agentTasks: Record<string, any>; foreignTriggers: Record<string, any> };
/** When each edit's fields were first sent: the same object sent again is a redo (the undo stack replays its recorded args). */
const firstSent = new WeakMap<object, number>();
/** When the edit that sent these fields was made (the undo policy names it in the restore it builds). */
export const editedAtOf = (fields: object): number => firstSent.get(fields) ?? Date.now();

/** What an edit action does: apply it to the draft, and answer with when the edit it restores was made, if it is a restore.
 *  An undo names that itself (`restored_at`). A redo is the original fields sent again. A trigger a restore leaves paused says so. */
export function runTriggerEdit(draft: TriggerDraft, taskId: string, fields: TriggerEdit): boolean | { restored_at: number } {
  const earlier = firstSent.get(fields);
  if (earlier === undefined) firstSent.set(fields, Date.now());
  const restoredAt = fields.restored_at ?? earlier;
  const row = draft.agentTasks[taskId] ?? draft.foreignTriggers[taskId];
  const was = row?.status;
  const ok = applyTriggerEdit(draft, taskId, fields, restoredAt);
  if (ok && was === "scheduled" && row?.status === "paused") noticeRestorePaused();
  return restoredAt !== undefined && fields.restored_at === undefined ? { restored_at: restoredAt } : ok;
}

// Mirrors the server's applyTaskUpdate on the draft. The stored
// event_filter is the server's to write (it resolves the project's repo),
// so an event schedule only clears the cadence fields here.
export function applyTriggerEdit(draft: TriggerDraft, taskId: string, edit: TriggerEdit, restoredAt?: number): boolean {
  const t = draft.agentTasks[taskId] ?? draft.foreignTriggers[taskId];
  if (t && !isTriggerEditable(t.status)) return false;
  if (!t) return true;
  // A plain edit applies as it is: a time the person saves that is already past means "run it". A restore is judged now.
  const restored = restoredAt === undefined ? { args: edit, pause: false } : restoredSchedule(t, edit, restoredAt);
  const fields = restored.args;
  if (fields.title !== undefined) t.title = fields.title.trim() || t.title;
  if (fields.prompt?.trim()) t.prompt = fields.prompt.trim();
  if (fields.mode !== undefined) t.mode = fields.mode === "apply" ? "apply" : "propose";
  if (fields.agent_type !== undefined) t.agent_type = fields.agent_type || (t.agent_definition ? undefined : "claude");
  if (fields.cc_account !== undefined) t.cc_account = fields.cc_account || undefined;
  if (fields.claude_profile !== undefined) t.claude_profile = fields.claude_profile || undefined;
  if (fields.project_path !== undefined) t.project_path = fields.project_path || undefined;
  // The cadence a scheduled trigger already has, stated again, keeps the next run (the server's scheduleRestated).
  // A run time the edit names is set as named.
  if (scheduleRestated(t, fields)) {
    if (fields.run_at !== undefined) t.run_at = fields.run_at;
  } else if (fields.schedule_type === "recurring" && fields.interval_ms) {
    t.schedule_type = "recurring";
    t.interval_ms = fields.interval_ms;
    t.run_at = fields.run_at ?? Date.now() + fields.interval_ms;
  } else if (fields.schedule_type === "event") {
    t.schedule_type = "event";
    t.run_at = undefined;
    t.interval_ms = undefined;
  } else if (fields.schedule_type === "once") {
    t.schedule_type = "once";
    t.run_at = fields.run_at ?? Date.now();
    t.interval_ms = undefined;
  } else if (fields.schedule_type === undefined) {
    if (fields.interval_ms !== undefined) t.interval_ms = fields.interval_ms;
    if (fields.run_at !== undefined) t.run_at = fields.run_at;
  }
  if (restored.pause) t.status = "paused";
  return true;
}
