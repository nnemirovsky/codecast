// What each local agent client can do in a trigger run, as data, and the one refusal every door reads
// (`cast trigger add`/`update`, the backend's writers, the scheduler at launch). A run starts headless
// with no person at it, so a client that cannot honor a choice must say so when the trigger is armed,
// never fail at 3 am. PURE isomorphic data: no Node or DOM APIs.
import type { LocalAgentClientId } from "./agentClients";

export interface TriggerClientSupport {
  /** A read-only run (`--safe`) is fenced: write tools removed, state-changing commands denied. */
  readOnlyFence: boolean;
  /** A saved Claude account (`--account`) can carry the run. */
  account: boolean;
  /** A Claude provider profile (`--profile`) can carry the run. */
  profile: boolean;
  /** The run's session id is assigned before it starts, so it links to the trigger from its first second,
   *  `cast send` from inside it names a session, and a run parked at a usage limit resumes it. */
  sessionIdUpFront: boolean;
  /** A definition's tool allowlist and denylist (`--as`) reach the client. */
  definitionTools: boolean;
  /** A definition's prompt (`--as`) reaches the client's system prompt (claude, pi: its own flag, grok: --rules). */
  definitionPrompt: boolean;
}

const NONE: TriggerClientSupport = {
  readOnlyFence: false, account: false, profile: false, sessionIdUpFront: false, definitionTools: false, definitionPrompt: false,
};

export const TRIGGER_CLIENT_SUPPORT: Record<LocalAgentClientId, TriggerClientSupport> = {
  claude: { readOnlyFence: true, account: true, profile: true, sessionIdUpFront: true, definitionTools: true, definitionPrompt: true },
  codex: NONE,
  cursor: NONE,
  gemini: NONE,
  opencode: NONE,
  pi: { ...NONE, definitionTools: true, definitionPrompt: true },
  grok: { ...NONE, definitionPrompt: true },
  muse: NONE,
  antigravity: NONE,
};

/** Clients a run can start. `claude_code` and `cowork` are the stored spellings of claude. */
const ALIASES: Record<string, LocalAgentClientId> = { claude_code: "claude", cowork: "claude" };

/** The client a trigger's `agent_type` names, or null for a value that names none. An unset one is claude, as the
 *  scheduler has always read it. Case, surrounding spaces and the `claude-code` spelling do not matter: `add` took the
 *  value as typed, so a stored "Claude-Code" is claude. */
export function triggerClientOf(agentType: string | null | undefined): LocalAgentClientId | null {
  const raw = (agentType ?? "").trim().toLowerCase();
  if (raw === "") return "claude";
  const key = ALIASES[raw] ?? ALIASES[raw.replace(/-/g, "_")] ?? raw;
  return Object.prototype.hasOwnProperty.call(TRIGGER_CLIENT_SUPPORT, key) ? (key as LocalAgentClientId) : null;
}

export const triggerClientNames = (): string[] => Object.keys(TRIGGER_CLIENT_SUPPORT);

/** Whether a run on this client needs a daemon that knows the client table and the pins: Claude and Codex are
 *  what every daemon launches. */
export function triggerNeedsNewDaemon(task: { agent_type?: string | null; cc_account?: string | null; claude_profile?: string | null }): boolean {
  const client = triggerClientOf(task.agent_type);
  return !!task.cc_account || !!task.claude_profile || (client !== null && client !== "claude" && client !== "codex");
}

export interface TriggerAgentChoice {
  agent_type?: string | null;
  /** "propose" is read-only. */
  mode?: string | null;
  cc_account?: string | null;
  claude_profile?: string | null;
  /** The trigger already exists. Only one stored run keeps going unfenced: a row that ITSELF stores the agent as exactly
   *  `codex` (`storedAgent`, as the row holds it: not `Codex`, which ran as claude and was fenced, and not a client a
   *  definition names) whose `mode` is propose, so it was read-only when it was armed and has always run without the
   *  fence. A definition that is read-only or limits tools, and every other spelling, is refused: nothing records that
   *  the definition said so when the trigger was armed, and a fence the client cannot hold is never dropped on a guess. */
  existing?: boolean;
  /** The `agent_type` the row stores, untouched: `agent_type` above is the client the run lands on (a definition may
   *  name it), which says nothing about what the row was armed with. */
  storedAgent?: string | null;
  /** The `--as` definition the run launches as: what it limits (read-only, a tool list) must hold on the client it
   *  runs on, or the run does not start. */
  definition?: TriggerDefinitionLimits | null;
}

/** What a definition says about the run that a client either enforces or cannot honor. */
export interface TriggerDefinitionLimits {
  name?: string;
  mode?: string | null;
  tools?: readonly string[] | null;
  disallowed_tools?: readonly string[] | null;
  subagents?: readonly unknown[] | null;
}

const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/i;

/** What is wrong with a choice, as a kind each surface words itself. `cli` is the sentence for the command line (it
 *  names `--account`, `cast accounts ls`); `plain` is the same thing for an app, naming no flag or command. */
export type TriggerRefusalKind =
  | "unknown_agent" | "two_pins" | "account_client" | "account_name" | "profile_client" | "profile_name"
  | "read_only_client" | "definition_read_only" | "tools_client" | "denylist_client";
export interface TriggerRefusal { kind: TriggerRefusalKind; cli: string; plain: string }

/** Why this choice cannot run, as a kind and both wordings, or null. */
export function triggerRefusalOf(choice: TriggerAgentChoice): TriggerRefusal | null {
  const client = triggerClientOf(choice.agent_type);
  if (!client) {
    const list = triggerClientNames().join(", ");
    return { kind: "unknown_agent", cli: `Unknown agent "${choice.agent_type}". Use one of: ${list}`, plain: `"${choice.agent_type}" is not an agent a trigger can run. Use one of: ${list}` };
  }
  const support = TRIGGER_CLIENT_SUPPORT[client];
  if (choice.cc_account && choice.claude_profile) {
    return {
      kind: "two_pins",
      cli: "A Claude account and a provider profile are two ways to pick who runs it: pass one of --account and --profile",
      plain: "A Claude account and a provider profile are two ways to pick who runs it. Keep one",
    };
  }
  if (choice.cc_account) {
    if (!support.account) return { kind: "account_client", cli: `${client} runs take no Claude account: --account is for claude runs`, plain: `${client} runs take no Claude account. Remove the account, or run it as claude` };
    if (!ACCOUNT_NAME_RE.test(choice.cc_account)) return { kind: "account_name", cli: `"${choice.cc_account}" is not an account name: see cast accounts ls`, plain: `"${choice.cc_account}" is not an account name` };
  }
  if (choice.claude_profile) {
    if (!support.profile) return { kind: "profile_client", cli: `${client} runs take no Claude provider profile: --profile is for claude runs`, plain: `${client} runs take no Claude provider profile. Remove the profile, or run it as claude` };
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(choice.claude_profile)) return { kind: "profile_name", cli: `"${choice.claude_profile}" is not a profile id: see cast profiles ls`, plain: `"${choice.claude_profile}" is not a profile id` };
  }
  const def = choice.definition;
  const defName = def?.name ? ` "${def.name}"` : "";
  const defReadOnly = def?.mode === "propose";
  const readOnly = choice.mode === "propose" || defReadOnly;
  const legacyCodex = choice.existing === true && choice.storedAgent === "codex" && choice.mode === "propose" && !defReadOnly;
  if (readOnly && !support.readOnlyFence && !legacyCodex) {
    return defReadOnly
      ? {
          kind: "definition_read_only",
          cli: `${client} runs cannot be fenced read-only (the tool fence is claude's) and the definition${defName} is read-only: run it as claude, or set the definition's mode to apply`,
          plain: `${client} runs cannot be read-only and the definition${defName} is read-only. Run it as claude, or set the definition to apply`,
        }
      : {
          kind: "read_only_client",
          cli: `${client} runs cannot be fenced read-only (the tool fence is claude's): turn read-only off, or run it as claude`,
          plain: `${client} runs cannot be read-only. Turn read-only off, or run it as claude`,
        };
  }
  // A tool list is a limit on what the run may do, so a client that cannot hold it does not run it unlimited.
  if (def?.tools?.length && !support.definitionTools) {
    return {
      kind: "tools_client",
      cli: `${client} takes no tool allowlist, so the limits of the definition${defName} cannot hold: only pi enforces an allowlist (on claude the allowed tools only pre-approve, they do not limit), so run it as pi, or drop the definition's tools`,
      plain: `${client} takes no tool allowlist, so the limits of the definition${defName} cannot hold. Run it as pi, or drop the definition's tools`,
    };
  }
  if (def?.disallowed_tools?.length && !support.readOnlyFence) {
    return {
      kind: "denylist_client",
      cli: `${client} takes no tool denylist, so the limits of the definition${defName} cannot hold: run it as claude, or drop its disallowed tools`,
      plain: `${client} takes no tool denylist, so the limits of the definition${defName} cannot hold. Run it as claude, or drop its disallowed tools`,
    };
  }
  return null;
}

/** Why this choice cannot run, or null. The sentence names the client and what to change, in the command line's words. */
export function triggerAgentRefusal(choice: TriggerAgentChoice): string | null {
  return triggerRefusalOf(choice)?.cli ?? null;
}

/** What a client cannot do in a run that is still allowed: each is said at `trigger add`, in the words of what the
 *  person asked for. */
export function triggerAgentNotes(choice: { agent_type?: string | null; agent_definition?: string | null; definition?: TriggerDefinitionLimits | null }): string[] {
  const client = triggerClientOf(choice.agent_type);
  if (!client) return [];
  const support = TRIGGER_CLIENT_SUPPORT[client];
  const notes: string[] = [];
  if (!support.sessionIdUpFront) {
    notes.push(`the ${client} run is linked to this trigger once its session syncs, and one parked at a usage limit starts over at its next firing instead of resuming`);
  }
  if (choice.agent_definition) {
    if (choice.definition?.subagents?.length && client !== "claude") notes.push(`${client} cannot start the definition's helpers, so they do not apply`);
    if (client === "claude" && choice.definition?.tools?.length) notes.push("claude takes the definition's allowed tools as pre-approved, not as a limit: the run can still use other tools");
    if (!support.definitionPrompt) notes.push(`${client} has no system prompt flag, so the definition's prompt does not apply`);
  }
  return notes;
}

/** A trigger whose runs are turns of a session (bound with --for, a role's seat, a project's main session): it runs on the
 *  account and with the permissions of that session, never in a spawned run of its own. A hosted routine's home is not one. */
export function triggerSessionBound(t: { hosted_home?: boolean | null; originating_conversation_id?: unknown; role_id?: unknown; project_id?: unknown; project_spawn?: boolean | null }): boolean {
  return !t.hosted_home && (!!t.originating_conversation_id || !!t.role_id || (!!t.project_id && !t.project_spawn));
}

type SessionFields = { hosted_home?: boolean | null; originating_conversation_id?: unknown; role_id?: unknown; project_id?: unknown; project_spawn?: boolean | null };

/** The definition a trigger's runs follow, as the row carries it. A session-bound trigger runs as no definition: its turn
 *  is the session's own (the agent, the account, the permissions), so what a definition names or limits does not reach it. */
export function triggerDefinitionOf<D>(t: SessionFields & { definition?: D | null }): D | undefined {
  return triggerSessionBound(t) ? undefined : t.definition ?? undefined;
}

/** Whether a trigger's run can change things: the one answer for the form, the confirm sheet, the list, the trigger's page
 *  and the phone. A spawned run is read-only when the trigger says so or the definition it runs as does. A session-bound
 *  trigger is a turn of its session: the trigger's mode governs spawned runs only (triggerFrame gives a turn the same frame
 *  either way), so such a run can write. */
export function triggerRunCanWrite(t: SessionFields & { mode?: string | null; definition?: { mode?: string | null } | null; definition_private_mode?: string | null }): boolean {
  if (triggerSessionBound(t)) return true;
  // A definition private to its owner reaches a teammate's row as its mode alone (`definition_private_mode`): what a run does shows in what it does, its name does not.
  return t.mode === "apply" && t.definition?.mode !== "propose" && t.definition_private_mode !== "propose";
}

/** The agent a trigger's runs land on: the one it names, else the one its definition names (a session-bound trigger
 *  follows no definition). */
export function triggerAgentOf(t: SessionFields & { agent_type?: string | null; definition?: { agent?: string | null } | null }): string | undefined {
  return t.agent_type || triggerDefinitionOf(t)?.agent || undefined;
}

/** The pin a trigger's runs launch on, as a short phrase: "account work", "profile claude-go", or undefined. */
export function triggerPinLabel(t: { cc_account?: string | null; claude_profile?: string | null }): string | undefined {
  return t.cc_account ? `account ${t.cc_account}` : t.claude_profile ? `profile ${t.claude_profile}` : undefined;
}

/** The agent a trigger's spawned runs start, for a row or a line: the client and its model, the definition that
 *  picks it when the trigger names none, and the pin. "claude/default", "opencode/default", "as scout/default". */
export function triggerAgentLabel(t: { agent_type?: string | null; model?: string | null; agent_definition?: string | null; cc_account?: string | null; claude_profile?: string | null }): string {
  // A hosted row (agent_type "codecast") has no local client, model or pin: its type is the whole label.
  if (t.agent_type && triggerClientOf(t.agent_type) === null) return t.agent_type;
  const agent = t.agent_type || (t.agent_definition ? `as ${t.agent_definition}` : "claude");
  const pin = triggerPinLabel(t);
  return `${agent}/${t.model || "default"}${pin ? ` (${pin})` : ""}`;
}

/** The agent a trigger's spawned runs start, as its page, its confirm ledger and the phone say it, or null when the trigger
 *  names none. A trigger that runs inside a session runs as no definition, so one it names does not make an agent. The pin
 *  is a fact of its own (`triggerPinLabel`). */
export function triggerAgentFact(t: Parameters<typeof triggerAgentLabel>[0] & Parameters<typeof triggerSessionBound>[0]): string | null {
  const definition = triggerSessionBound(t) ? undefined : t.agent_definition;
  return t.agent_type || definition ? triggerAgentLabel({ ...t, agent_definition: definition, cc_account: undefined, claude_profile: undefined }) : null;
}

/** An edit that states the schedule a live trigger already has (`--every 1d` on a daily trigger, a form that sends its
 *  cadence back with a new title) changes nothing about it: the next run keeps its time. It counts only for a trigger
 *  that is `scheduled` with a run time still ahead, because that is the only run time worth keeping: a paused or
 *  lapsed one has its next run worked out again, as it was before the edit stated anything. An event schedule is
 *  never restated (its filter is the server's to resolve), and another interval or kind is a schedule edit. A run
 *  time the edit names is set as named, whichever it is. One function for the server and the form's mirror of it. */
export function scheduleRestated(
  task: { status?: string | null; schedule_type: string; interval_ms?: number | null; run_at?: number | null },
  args: { schedule_type?: string; interval_ms?: number | null },
  now: number = Date.now(),
): boolean {
  if (task.status !== "scheduled" || typeof task.run_at !== "number" || task.run_at <= now) return false;
  if (args.schedule_type === undefined || args.schedule_type !== task.schedule_type) return false;
  return args.schedule_type === "recurring" ? args.interval_ms === task.interval_ms : args.schedule_type === "once";
}

/** The `restore` flag a store action answers with when it is a redo: the dispatch sends it along with the edit's fields. */
export const restoreOf = (result: unknown): { restore?: true } => ((result as { restore?: unknown } | null)?.restore === true ? { restore: true } : {});

/** What a restore (an undo, or a redo of an edit) does with a schedule, judged when it is applied (an undo can wait offline).
 *  A plain edit has no such rule: a time a person saves that is already past means "run it". A restore never starts a run.
 *  - it names no schedule (a title, an agent, a pin): nothing is judged, the row keeps its time and its status.
 *  - once: the time comes back as it is. If it is not ahead, the trigger is paused (`pause`), and Resume runs it.
 *  - recurring: the run time comes back while it is still ahead, and otherwise it is the next slot of the old cadence after
 *    now (so a hosted routine keeps its time of day). With no time it is armed one interval from now.
 *  - event: no run time. */
export function restoredSchedule<A extends { schedule_type?: string; interval_ms?: number | null; run_at?: number | null }>(
  task: { status?: string | null; schedule_type: string; interval_ms?: number | null },
  args: A,
  now: number = Date.now(),
): { args: A; pause: boolean } {
  if (args.schedule_type === undefined && args.interval_ms === undefined && args.run_at === undefined) return { args, pause: false };
  const kind = args.schedule_type ?? task.schedule_type;
  if (kind === "once") {
    const at = args.run_at ?? now;
    return { args: { ...args, run_at: at }, pause: at <= now && task.status === "scheduled" };
  }
  const at = args.run_at;
  const every = args.interval_ms ?? task.interval_ms;
  if (kind === "event" || typeof at !== "number" || !every) return { args: { ...args, run_at: undefined }, pause: false };
  return { args: { ...args, run_at: at > now ? at : at + Math.ceil((now - at + 1) / every) * every }, pause: false };
}

/** The sentence a pin the machine cannot honor fails a run with. */
export const PIN_NEVER_FALLS_BACK = "The run was not started on another account: a pin is a choice about who pays";

/** The failure words that name an agent definition, with any name between the quotes: the daemon writes
 *  `could not read agent definition "x" (...)`, and it and the server write `agent definition "x" no longer exists`, and the
 *  refusals name it as `the definition "x" is read-only` or `the limits of the definition "x" cannot hold`.
 *  Matched by their form, never by a name the reader's row happens to know: an owner who points the trigger at another
 *  definition leaves the old name in older failure text. The whole sentence is matched, not the word: a run that went
 *  well and tells of a `definition "x"` in the code it read keeps its summary. */
const DEFINITION_NAMED = /could not read agent definition "[^"]*"|agent definition "[^"]*" no longer exists|the definition "[^"]*" is read-only|the limits of the definition "[^"]*" cannot hold/;
export const failureNamesDefinition = (summary: string | null | undefined): boolean => !!summary && DEFINITION_NAMED.test(summary);

const PIN_SAVED_LIST = /no saved account named "[^"]*" on this machine \(saved: /;

/** A failed run's summary as someone other than the trigger's owner reads it. A pin failure names the owner's account
 *  or profile (and lists the accounts they have saved), and a definition failure names a definition, which is theirs to
 *  know, so those summaries say only that the pin or the definition was not available. A run that did not fail keeps its
 *  summary (`failed` false). A row from before the flag existed (`failed` unset) is worded only for a whole sentence the
 *  daemon or the server writes. Any other failure of a run known to have failed keeps its words and loses only a pin's name, wherever it stands as a whole word. */
export function runSummaryForOthers(summary: string | null | undefined, pins: { cc_account?: string | null; claude_profile?: string | null } = {}, failed?: boolean | null): string | undefined {
  if (!summary) return summary ?? undefined;
  if (failed === false) return summary;
  const names = [pins.cc_account, pins.claude_profile].filter((n): n is string => !!n);
  if (summary.includes(PIN_NEVER_FALLS_BACK) || PIN_SAVED_LIST.test(summary)) {
    return "Failed: the run was not started because the account or profile this trigger is pinned to was not available. Only the trigger's owner sees which";
  }
  if (failureNamesDefinition(summary)) return "Failed: the run was not started because the agent definition this trigger names was not available. Only the trigger's owner sees which";
  // Any other failure keeps its words and loses only the owner's name, wherever it stands as a whole word ("network" and "worked" keep theirs).
  return failed === true ? names.reduce((out, n) => out.replace(new RegExp(`(?<!\\w)${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`, "g"), "…"), summary) : summary;
}

/** Why a run whose agent definition is gone does not start: it may be what made the run read-only. The daemon words its
 *  failure with it, and the server words an older daemon's refusal the same way (that daemon would run without it). */
export const definitionGoneReason = (name: string): string => `agent definition "${name}" no longer exists. Restore it, or point the trigger at another with cast trigger update`;

/** The error an older daemon's claim of a trigger it cannot run is answered with. */
export const OLD_DAEMON_PIN_ERROR =
  "This machine's codecast is older than this trigger (its agent or account pin is newer than it knows). Update it with: cast update. The run was not started on another account or agent";
