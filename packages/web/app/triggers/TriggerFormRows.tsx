"use client";

import { useT } from "../../hooks/useI18n";
import { SelectBox } from "../../components/ui/select-box";
import { TriggerPinPicker } from "../../components/triggers/TriggerPinPicker";
import { triggerAgentOptions, type TriggerPin } from "../../lib/triggerPicks";

// A labeled row on a hairline: label in a fixed column, the control bare
// beside it. The rule under each row is the control's line; it turns cyan
// while the row holds focus. Same grammar as the settings kit's rows.
// Module scope on purpose: declared inside TriggerForm it was a new component
// type each render, so every field remounted and lost focus.
export function FormRow({ label, children, className = "" }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`flex items-start gap-4 border-b border-sol-border/40 focus-within:border-sol-cyan/70 transition-colors ${className}`}>
      <span className="w-[4.75rem] flex-shrink-0 whitespace-nowrap pt-2 select-none text-mark uppercase tracking-widest text-sol-text-dim">{label}</span>
      <div className="flex-1 min-w-0 flex flex-wrap items-center gap-x-4 gap-y-1">{children}</div>
    </div>
  );
}

/** Which agent runs the trigger: every agent a trigger can run, in the new-session picker's order and names. `children`
 *  sit beside it (the read-only box). */
export function AgentRow({ agent, locked, onChange, fromPrivate, children }: { agent: string; locked: boolean; onChange: (agent: string) => void; fromPrivate?: boolean; children?: React.ReactNode }) {
  const t = useT();
  // The trigger names no agent and its definition, private to its owner, does: that agent is not the viewer's to read, and "Claude" would be a guess.
  if (fromPrivate) return (
    <FormRow label={t("Agent")}>
      <SelectBox variant="bare" aria-label={t("Agent")} value="" disabled onChange={() => {}} className="disabled:cursor-not-allowed disabled:text-sol-text-muted">
        <option value="">{t("From a definition private to its owner")}</option>
      </SelectBox>
      {children}
    </FormRow>
  );
  return (
    <FormRow label={t("Agent")}>
      <SelectBox variant="bare" aria-label={t("Agent")} value={agent} disabled={locked} title={locked ? t("Only its owner can change this") : undefined} onChange={(e) => onChange(e.target.value)} className="disabled:cursor-not-allowed disabled:text-sol-text-muted">
        {triggerAgentOptions().map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        {!triggerAgentOptions().some((o) => o.id === agent) && <option value={agent}>{agent}</option>}
      </SelectBox>
      {children}
    </FormRow>
  );
}

/** The definition a trigger runs as, by name. One that no longer exists is said so: the run would fail on it, and a copy
 *  may leave it off (`onDrop`). One that is private to its owner has no name here: a copy of it runs without its limits. */
export function DefinitionRow({ name, found = true, onDrop, privateToOwner, copy }: { name?: string; found?: boolean; onDrop?: () => void; privateToOwner?: boolean; copy?: boolean }) {
  const t = useT();
  return (
    <FormRow label={t("Runs as")}>
      {privateToOwner ? (
        <span className="min-w-0 break-words py-2 text-meta text-sol-text-dim">{copy ? t("A definition private to its owner, which does not come with the copy: it may change things") : t("A definition private to its owner")}</span>
      ) : (
        <>
          <span className="min-w-0 break-words py-2 text-meta font-mono text-sol-text-muted">{name}</span>
          {!found && <span className="text-meta text-sol-red">{t("no longer exists")}</span>}
          {onDrop && <button type="button" onClick={onDrop} className="text-meta text-sol-text-dim hover:text-sol-text underline-offset-2 hover:underline">{t("Leave it off")}</button>}
        </>
      )}
    </FormRow>
  );
}

/** Who pays for the runs. The viewer's own trigger offers the machine's login, an account or a profile in one control.
 *  Another person's trigger shows only that it is pinned (`label` is the pin its owner reads, `hidden` one that is not the
 *  viewer's to read). An agent that takes no pin has no row, unless the trigger had one: then the row says it comes off with
 *  the save. `none` is a copy that arrives with no pin. */
export function RunsOnRow({ session, takesPin, pin, held, label, hidden, none, dropped, locked, onPick }: {
  /** A trigger that runs inside a session: its runs use that session's own account. */
  session?: boolean;
  takesPin: boolean;
  pin: TriggerPin;
  held: TriggerPin;
  label?: string;
  hidden?: boolean;
  none?: boolean;
  /** What comes off with the save, in words, for an agent that takes no pin. */
  dropped?: string;
  locked: boolean;
  onPick: (pin: TriggerPin) => void;
}) {
  const t = useT();
  if (session) return <FormRow label={t("Runs on")}><span className="min-w-0 break-words py-2 text-meta text-sol-text-muted">{t("Its session's own account")}</span></FormRow>;
  if (takesPin && !locked) {
    return (
      <FormRow label={t("Runs on")}>
        <TriggerPinPicker value={pin} held={held} onChange={onPick} />
        {none && !pin.cc_account && !pin.claude_profile && <span className="text-meta text-sol-text-dim">{t("Starts with no pin: the original's belongs to its owner")}</span>}
      </FormRow>
    );
  }
  const text = takesPin ? (label ?? (hidden ? t("Pinned by its owner") : undefined)) : dropped;
  if (!text) return null;
  return (
    <FormRow label={t("Runs on")}>
      <span className="min-w-0 break-words py-2 text-meta font-mono text-sol-text-muted">{text}</span>
    </FormRow>
  );
}
