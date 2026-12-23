// What the trigger form starts from and how it reads a cadence: the duration the field takes (a parity port of
// `cast trigger add --in/--every`) and the values of a stored trigger, a copy or a blank form.
import { TRIGGER_EVENT_SHORTHANDS, eventFilterForSave, triggerEventShorthand } from "@codecast/shared/contracts";
import { fmtClock, fmtDuration } from "../../components/triggerCadence";
import { runValuesOf } from "./triggerFormFields";

export function parseDuration(input: string): number | undefined {
  const match = input.toLowerCase().trim().match(/^(\d+)\s*(s|sec|m|min|h|hr|hour|d|day)s?$/);
  if (!match) return undefined;
  const num = parseInt(match[1]);
  const unit = match[2][0];
  if (unit === "s") return num * 1000;
  if (unit === "m") return num * 60 * 1000;
  if (unit === "h") return num * 60 * 60 * 1000;
  if (unit === "d") return num * 24 * 60 * 60 * 1000;
  return undefined;
}

/** What the event select shows for a filter it has no shorthand for: the stored filter itself, so picking any named event is a change. */
export const CUSTOM_EVENT = "custom";
/** The filter a save sends for the event the form shows (the stored one stays as it is while the select says custom). */
export const eventFilterToSave = (key: string, prior: Parameters<typeof eventFilterForSave>[1]) => (key === CUSTOM_EVENT ? prior : eventFilterForSave(key, prior));

export type SchedKind = "now" | "in" | "every" | "on";

// interval_ms / delay back to a token parseDuration understands ("90m" if not a
// clean hour/day boundary, else "2h" / "3d"). An interval that is not whole minutes prints exactly ("90s").
const intervalToken = (ms: number): string => (ms % 60_000 === 0 ? msToDurationToken(ms) : `${Math.round(ms / 1000)}s`);
function msToDurationToken(ms: number): string {
  const mins = Math.max(Math.round(ms / 60_000), 1);
  if (mins % (60 * 24) === 0) return `${mins / (60 * 24)}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

export function deriveInitial(t: any | undefined) {
  if (!t) {
    // Human-created schedules default to apply: you wrote the prompt, it just
    // does the task. Read-only is the marked exception (the checkbox below).
    // Agent-created schedules (cast trigger add) still default to propose —
    // their prompts were never reviewed by a person.
    return { ...runValuesOf(undefined), kind: "in" as SchedKind, duration: "30m", eventKey: "pr_comment" };
  }
  let kind: SchedKind = "in";
  let duration = "30m";
  let eventKey = "pr_comment";
  if (t.schedule_type === "recurring" && t.interval_ms) {
    kind = "every";
    duration = intervalToken(t.interval_ms);
  } else if (t.schedule_type === "event") {
    kind = "on";
    // A filter nothing names reads back as its raw pair, which is not one of the options: the select says custom and keeps it.
    const named = triggerEventShorthand(t.event_filter ?? undefined);
    eventKey = named && TRIGGER_EVENT_SHORTHANDS[named] ? named : CUSTOM_EVENT;
  } else if (t.schedule_type === "once" && t.run_at) {
    kind = "in";
    duration = msToDurationToken(Math.max(t.run_at - Date.now(), 60_000));
  }
  return { ...runValuesOf(t), kind, duration, eventKey };
}

type Initial = ReturnType<typeof deriveInitial>;
export type Schedule = Pick<Initial, "kind" | "duration" | "eventKey">;
/** What the person has changed in the form, by field: the cadence is one field, and so is the pin. */
export type Touched = Partial<Pick<Initial, "prompt" | "title" | "mode" | "agent" | "project">> & { schedule?: Schedule; pin?: { cc_account?: string; claude_profile?: string } };

/** What the form shows of each field: the person's value once they have touched it, else the row as it is now (`live`). */
export function shownValues(live: Initial, edits: Touched): Initial & { scheduleTouched: boolean } {
  return { ...live, ...(edits.prompt !== undefined && { prompt: edits.prompt }), ...(edits.title !== undefined && { title: edits.title }), ...(edits.mode && { mode: edits.mode }), ...(edits.agent !== undefined && { agent: edits.agent }), ...(edits.project !== undefined && { project: edits.project }), ...edits.schedule, scheduleTouched: !!edits.schedule };
}

/** What the cadence field says will happen. A cadence left alone says what the row does as it is (its next run, or what Resume
 *  does), a paused trigger whose cadence is edited (or set to now or an event) stays paused and says so, and one whose run time has passed is due, not
 *  "next" at a time behind us. */
export function cadencePreview(o: { kind: SchedKind; parsed: number | undefined; touched: boolean; isEdit: boolean; status?: string; runAt?: number; now?: number }): string | null {
  const { kind, parsed } = o;
  const now = o.now ?? Date.now();
  if (kind === "now" || kind === "on") return o.isEdit && o.status === "paused" && o.touched ? "stays paused until you resume" : null;
  if (parsed === undefined) return "format: 30m, 2h, 1d";
  const paused = o.isEdit && o.status === "paused";
  const every = kind === "every" ? `every ${fmtDuration(parsed)}, ` : "";
  if (o.isEdit && !o.touched) {
    if (paused) return o.runAt && o.runAt > now ? `paused, resume runs it at ${fmtClock(o.runAt)}` : "paused, resume runs it at once";
    return !o.runAt ? null : o.runAt > now ? `${every}next run ${fmtClock(o.runAt)}` : `${every}due now`;
  }
  if (paused) return kind === "in" ? `stays paused, resume runs it at ${fmtClock(now + parsed)}` : `${every}stays paused until you resume`;
  return kind === "in" ? `runs at ${fmtClock(now + parsed)}` : `${every}first run ${fmtClock(now + parsed)}`;
}
