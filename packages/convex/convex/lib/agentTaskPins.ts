// The agent and account a trigger's runs launch on, as the backend holds them: what a write may set (the refusal the
// CLI and the apps share, contracts/triggerAgent) and what a daemon too old to honor them is told. A pin is a choice
// about who pays, so a run never starts on another account because a machine could not read it.
import { v } from "convex/values";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { OLD_DAEMON_PIN_ERROR, definitionGoneReason, type TriggerAgentChoice, type TriggerDefinitionLimits, failureNamesDefinition, runSummaryForOthers, triggerAgentRefusal, triggerClientOf, triggerNeedsNewDaemon, triggerRefusalOf } from "@codecast/shared/contracts/triggerAgent";
import type { Doc, Id } from "../_generated/dataModel";
import { heldKeysFor, workspaceKey } from "./access";
import { type TaskCtx, parkedRunKept, patchTask, projectRunsInline, rewriterOf } from "./agentTaskRows";

/** Throws the reason this agent, mode and pin cannot run. A hosted routine's agent is not a local client, and a row
 *  that sets none of them has nothing to check. */
export function refuseTaskAgent(choice: TriggerAgentChoice, plain = false): void {
  if (isHostedAgentType(choice.agent_type)) return;
  const refusal = triggerRefusalOf(choice); // an app's person reads the plain sentence, the command line the one that names its flags
  if (refusal) throw new Error(plain ? refusal.plain : refusal.cli);
}

/** A trigger that runs inside a session (bound with --for, a project's main session, a role's seat) is a turn of that
 *  session, which keeps the account and profile it already runs on: a pin there would be stored and ignored. Throws
 *  when the trigger has one. */
export function refusePinInSession(t: {
  cc_account?: string | null;
  claude_profile?: string | null;
  originating_conversation_id?: unknown;
  role_id?: unknown;
  project_id?: unknown;
  project_spawn?: boolean | null;
}, plain = false): void {
  if (!t.cc_account && !t.claude_profile) return;
  const inSession = !!t.originating_conversation_id || !!t.role_id || projectRunsInline({ project_id: t.project_id as never, project_spawn: t.project_spawn ?? undefined });
  if (inSession) {
    throw new Error(plain
      ? "A trigger that runs inside a session keeps the account that session runs on, so it takes no account or profile of its own. Remove the pin"
      : "A trigger that runs inside a session keeps the account that session runs on, so it takes no --account or --profile: add --spawn to start a fresh session for each run, or remove the pin");
  }
}

/** A trigger as another person sees it: which account or profile pays for its runs is its owner's business (a
 *  conversation keeps the same to its owner), so the names go, a bare `pinned` says there is one, and a failed run's
 *  summary that names them is worded without. The owner's own row is returned as it is. Every path that returns a
 *  trigger or one of its edit snapshots goes through this. */
export function pinsForViewer<T extends { cc_account?: string | null; claude_profile?: string | null; last_run_summary?: string | null; last_run_failed?: boolean | null }>(row: T, isOwn: boolean): T & { pinned?: true } {
  if (isOwn) return row;
  const { cc_account: _account, claude_profile: _profile, ...rest } = row;
  const summary = runSummaryForOthers(row.last_run_summary, row, row.last_run_failed);
  const hidden = { ...rest, ...(row.last_run_summary ? { last_run_summary: summary } : {}) };
  return (_account || _profile ? { ...hidden, pinned: true } : hidden) as unknown as T & { pinned?: true };
}

/** The pins a write carries, with "" (the edit's way to clear one) read as none. */
export function pinsOf(args: { cc_account?: string | null; claude_profile?: string | null }): { cc_account?: string; claude_profile?: string } {
  return {
    ...(args.cc_account?.trim() ? { cc_account: args.cc_account.trim() } : {}),
    ...(args.claude_profile?.trim() ? { claude_profile: args.claude_profile.trim() } : {}),
  };
}

// The client a trigger's `--as` definition names, read when the run is claimed. A trigger that names a definition and
// no agent stores no agent_type, so what runs follows the definition as it is now, edited or not.
/** The definition `name` the user can see (their personal one first, as `agent_definitions.resolve` orders them) with the
 *  workspace key it lives in, or undefined when it does not exist. */
async function definitionRowOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<{ row: any; key: string } | undefined> {
  const personal = workspaceKey({ type: "personal", userId });
  const keys = await heldKeysFor(ctx as any, userId);
  for (const key of [personal, ...[...keys].filter((k) => k !== personal)]) {
    const row: any | null = await ctx.db
      .query("agent_definitions")
      .withIndex("by_workspace_name", (q: any) => q.eq("workspace", key).eq("name", name))
      .first();
    if (row) return { row, key };
  }
  return undefined;
}

/** The definition `name` the user can see: the client it names and what it limits, or undefined when it does not exist. */
export async function definitionOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<(TriggerDefinitionLimits & { agent?: string }) | undefined> {
  const found = await definitionRowOf(ctx, userId, name);
  if (!found) return undefined;
  const { row } = found;
  return { name, agent: row.agent ?? undefined, mode: row.mode, tools: row.tools, disallowed_tools: row.disallowed_tools, subagents: row.subagents };
}

/** The `agent` of the definition `name`, or undefined when it names none or does not exist. */
export async function definitionClientOf(ctx: { db: any }, userId: Id<"users">, name: string): Promise<string | undefined> {
  return (await definitionOf(ctx, userId, name))?.agent;
}

/** The trigger as a claim hands it to the daemon, and what the run it starts or resumes may do. One answer for the first
 *  claim, a retried one and the old-daemon check, so they cannot differ on it. A run parked at a limit is resumed only
 *  while it is still what the trigger starts (parkedRunKept): otherwise the parked session is dropped and the run starts
 *  fresh on the trigger's settings as they are now. */
export async function claimView(ctx: TaskCtx, task: Doc<"agent_tasks">) {
  const definition = task.agent_definition ? await definitionOf(ctx, task.user_id, task.agent_definition) : undefined;
  const agent = task.agent_type ?? definition?.agent;
  const kept = await parkedRunKept(ctx, task, triggerClientOf(agent));
  return { row: { ...forTranscript(task), parked_run_session_uuid: kept ? task.parked_run_session_uuid : undefined, ...kept }, agent, definition };
}

/** A trigger as the daemon builds a run's frame from it. The frame names the previous run and goes into a transcript a
 *  team may read, so the last run's failure is worded as anyone but the owner reads it: no saved account, no definition
 *  name (the owner's own trigger log keeps them). Worded here, where the claim is built, so an older daemon is covered too. */
export function forTranscript<T extends { last_run_summary?: string | null; last_run_failed?: boolean | null; cc_account?: string | null; claude_profile?: string | null }>(task: T): T {
  return task.last_run_summary ? { ...task, last_run_summary: runSummaryForOthers(task.last_run_summary, task, task.last_run_failed) } : task;
}

/** A claim by a daemon that did not say it honors pins, of a trigger the newer clients made (its agent, possibly the one its
 *  definition names now, its pin or the pin of the run it resumes, or limits its client cannot hold): the run is not started
 *  and the failure is on the trigger's log. The schedule is left alone, because the trigger is any machine's to run and
 *  another one on a newer codecast must still find it due. The note is written once, not on every poll of the old one. */
export async function refusedForOldDaemon(ctx: TaskCtx, task: Doc<"agent_tasks">, runPins: boolean | undefined, view: Awaited<ReturnType<typeof claimView>>): Promise<boolean> {
  if (runPins || task.originating_conversation_id) return false;
  const { row, agent, definition } = view;
  const named = triggerClientOf(agent);
  const limited = triggerAgentRefusal({ agent_type: named === null ? "claude" : agent, storedAgent: task.agent_type, mode: task.mode, cc_account: row.cc_account, claude_profile: row.claude_profile, existing: true, definition });
  const needsNew = !!limited || triggerNeedsNewDaemon({ ...row, agent_type: agent });
  const gone = !needsNew && !!task.agent_definition && !definition; // an older daemon would run without it, and without the read-only mode it set
  if (!needsNew && !gone) return false;
  const summary = `Failed: ${gone ? definitionGoneReason(task.agent_definition!) : OLD_DAEMON_PIN_ERROR}`;
  if (task.last_run_summary !== summary || task.last_run_failed !== true) await patchTask(ctx, task, { last_run_summary: summary, last_run_failed: true });
  return true;
}

/** The definition a trigger runs as, as the viewer reads it: its name and what it sets on the run. */
export type RowDefinition = { name: string; agent?: string; mode?: "apply" | "propose" };

/** What the viewer is told of the definition a row names. `definition` is the one the RUN uses (the owner resolves the
 *  name, so a viewer's own definition of that name changes nothing about the owner's runs), and is told only when the
 *  viewer can read that very definition: the workspace it lives in is one they hold. `mine` is what the viewer's own
 *  resolution of the name finds, for a copy of the trigger, which is theirs to run. */
/** `privateMode`: the mode of a definition the viewer cannot read, which they are told without its name. */
export type DefinitionView = { definition?: RowDefinition; mine?: RowDefinition | null; privateMode?: RowDefinition["mode"] };
const definitionKey = (owner: unknown, name: string) => `${String(owner)}\u0000${name}`;
const rowDefinitionOf = (name: string, def: { agent?: string; mode?: string | null }): RowDefinition => ({ name, ...(def.agent ? { agent: def.agent } : {}), ...(def.mode ? { mode: def.mode as RowDefinition["mode"] } : {}) });
const sameDefinition = (a: RowDefinition | null | undefined, b: RowDefinition | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The definitions these rows name, as `viewerId` may read them, by owner and name (`ownerId` names the owner of rows that
 *  carry no user_id, an edit's snapshots). A definition private to its owner is not named to anyone else. */
export async function readableDefinitions(ctx: { db: any }, viewerId: Id<"users">, rows: Array<{ user_id?: unknown; agent_definition?: string | null } | null | undefined>, ownerId?: Id<"users">): Promise<Map<string, DefinitionView>> {
  const found = new Map<string, DefinitionView>();
  if (!rows.some((r) => r?.agent_definition)) return found; // no row names one: the viewer's memberships are not read
  const held = await heldKeysFor(ctx as any, viewerId);
  for (const r of rows) {
    const name = r?.agent_definition;
    const owner = ownerId ?? r?.user_id;
    if (!name || !owner || found.has(definitionKey(owner, name))) continue;
    const mine = await definitionOf(ctx, viewerId, name);
    if (String(owner) === String(viewerId)) {
      found.set(definitionKey(owner, name), { definition: mine && rowDefinitionOf(name, mine) });
      continue;
    }
    const theirs = await definitionRowOf(ctx, owner as Id<"users">, name);
    found.set(definitionKey(owner, name), {
      definition: theirs && held.has(theirs.key) ? rowDefinitionOf(name, theirs.row) : undefined,
      ...(theirs && !held.has(theirs.key) && theirs.row.mode ? { privateMode: theirs.row.mode } : {}),
      mine: mine ? rowDefinitionOf(name, mine) : null,
    });
  }
  return found;
}

/** A trigger row (or an edit snapshot of one) as the viewer reads it: its pins as pinsForViewer words them, its
 *  definition with what it sets (`definition`), and for another person's trigger whose definition the viewer cannot read,
 *  no definition name at all (`definition_private`: there is one, and its mode alone as `definition_private_mode`). A
 *  trigger of another person's whose definition the viewer's own resolution reads differently says so (`viewer_definition`,
 *  null when they have none): a copy of it is theirs to run. */
export function viewerRow<T extends { user_id?: unknown; cc_account?: string | null; claude_profile?: string | null; last_run_summary?: string | null; agent_definition?: string | null }>(row: T, isOwn: boolean, defs: Map<string, DefinitionView>, ownerId?: unknown): T & { pinned?: true; definition?: RowDefinition; viewer_definition?: RowDefinition | null; definition_private?: true; definition_private_mode?: RowDefinition["mode"] } {
  const shown = pinsForViewer(row, isOwn);
  const name = shown.agent_definition;
  const view = name ? defs.get(definitionKey(ownerId ?? row.user_id, name)) : undefined;
  if (!name || isOwn) return view?.definition ? { ...shown, definition: view.definition } : shown;
  if (view?.definition) return { ...shown, definition: view.definition, ...(sameDefinition(view.definition, view.mine) ? {} : { viewer_definition: view.mine ?? null }) };
  const { agent_definition: _name, ...rest } = shown;
  return { ...rest, definition_private: true, ...(view?.privateMode ? { definition_private_mode: view.privateMode } : {}) } as unknown as T & { pinned?: true; definition_private?: true; definition_private_mode?: RowDefinition["mode"] };
}

/** `viewerRow` for each of `rows`: a row is the viewer's own when it is theirs (`ownerId` names the owner of rows that
 *  carry no user_id, an edit's snapshots). */
export async function viewerRows<T extends { user_id?: unknown; cc_account?: string | null; claude_profile?: string | null; last_run_summary?: string | null; agent_definition?: string | null }>(ctx: { db: any }, viewerId: Id<"users">, rows: T[], ownerId?: Id<"users">): Promise<Array<T & { pinned?: true; definition?: RowDefinition; viewer_definition?: RowDefinition | null; definition_private?: true; definition_private_mode?: RowDefinition["mode"] }>> {
  const defs = await readableDefinitions(ctx, viewerId, rows, ownerId);
  return rows.map((r) => viewerRow(r, String(ownerId ?? r.user_id) === String(viewerId), defs, ownerId));
}

/** The pin fields an edit names (`""` clears one), as the patch they make. */
export function pinPatchOf(args: { cc_account?: string; claude_profile?: string }): { cc_account?: string; claude_profile?: string } {
  return {
    ...(args.cc_account !== undefined ? { cc_account: args.cc_account.trim() || undefined } : {}),
    ...(args.claude_profile !== undefined ? { claude_profile: args.claude_profile.trim() || undefined } : {}),
  };
}

/** The pin a web write may name: the saved Claude account or the provider profile a run launches on. Their names
 *  are judged by the one shared check (refuseTaskAgentFor), not by the validator. */
export const PIN_ARG_VALIDATORS = { cc_account: v.optional(v.string()), claude_profile: v.optional(v.string()) };

/** A routine for the hosted assistant runs on no machine, so it takes no pin. */
export function withoutPins<T extends { cc_account?: unknown; claude_profile?: unknown }>(args: T): T {
  return { ...args, cc_account: undefined, claude_profile: undefined };
}

/** The pin a new trigger from the web carries: the one it names (a person's pick), else, for a copy, the one of the
 *  original (when it is the caller's own: a teammate's pin never reaches a copy), so an older web client that sends only
 *  `copy_pins_from` keeps working. What the new trigger is must be runnable. */
export async function copiedWithPins<T extends { agent_type?: string | null; mode?: string | null; agent_definition?: string | null; cc_account?: string | null; claude_profile?: string | null }>(ctx: { db: any }, userId: Id<"users">, args: T, from: Id<"agent_tasks"> | undefined): Promise<T> {
  const named = pinsOf(args);
  const original = !named.cc_account && !named.claude_profile && from ? await ctx.db.get(from) : null;
  const { cc_account: _account, claude_profile: _profile, ...rest } = args;
  const copy = { ...rest, ...named, ...(original && String(original.user_id) === String(userId) ? pinsOf(original) : {}) } as T;
  // A definition the person cannot read is no definition they can name: a missing one and a private one get the same answer.
  if (copy.agent_definition && !(await definitionOf(ctx, userId, copy.agent_definition))) throw new Error(`There is no agent definition named "${copy.agent_definition}" for you to run as`);
  await refuseTaskAgentFor(ctx, userId, copy, true);
  return copy;
}

/** refuseTaskAgent with the trigger's definition read in: a read-only mode or tool limits the definition carries must
 *  hold on the client the run lands on, which the definition may name itself when the trigger names none. */
export async function refuseTaskAgentFor(
  ctx: { db: any },
  userId: Id<"users">,
  choice: { agent_type?: string | null; mode?: string | null; cc_account?: string | null; claude_profile?: string | null; agent_definition?: string | null; existing?: boolean },
  plain = false,
  reader?: Id<"users">,
): Promise<void> {
  const found = choice.agent_definition ? await definitionOf(ctx, userId, choice.agent_definition) : undefined;
  // The definition is read as its owner reads it (the run uses that), but a refusal names it only to someone who may read
  // that very definition: a role's seat runner is not the owner and may not.
  const named = !found || !reader || !!(await readableDefinitions(ctx, reader, [{ user_id: userId, agent_definition: choice.agent_definition }])).get(definitionKey(userId, choice.agent_definition!))?.definition;
  const definition = found && !named ? { ...found, name: undefined } : found;
  refuseTaskAgent({ ...choice, agent_type: choice.agent_type || definition?.agent, storedAgent: choice.agent_type, definition }, plain);
}

// What a trigger runs and where are one account's (ct-96220): the precheck is
// a shell command its daemon runs, the home and target are the sessions it
// lands in, and the prompt, agent, checkout and permissions are what a run
// starts with. Anyone who may manage a trigger still pauses, cancels, runs,
// reschedules and retitles it; a person changing what it runs must be the
// account rewriterOf names. The server's own rewrites of a role's routines
// (a prompt brought up to date) are not a person's and pass.
const RUN_FIELD_WORDS: Record<string, string> = {
  watch: "watch priority", precheck: "precheck", precheck_mode: "precheck", originating_conversation_id: "the session it runs in", target_conversation_id: "the thread it posts to",
  prompt: "prompt", agent_type: "agent", model: "model", agent_definition: "agent definition", cc_account: "account", claude_profile: "profile", project_path: "checkout", mode: "permissions",
  created_device_id: "machine",
};

export async function assertMayRewrite(ctx: TaskCtx, task: Doc<"agent_tasks">, changed: string[], userId: Id<"users">): Promise<void> {
  const words = [...new Set(changed.map((k) => RUN_FIELD_WORDS[k]).filter(Boolean))];
  if (!words.length) return;
  const rewriter = await rewriterOf(ctx, task);
  if (String(rewriter.userId) === String(userId)) return;
  const what = words.join(", ");
  throw new Error(rewriter.seat
    ? `Only the account running this role's session can change its ${what}: it runs on that machine`
    : `Only the trigger's owner can change its ${what}: it runs on their machine`);
}

/** What an edit of the agent, mode, pin or definition makes the trigger must be runnable. Who may make the edit is
 *  asked first: a refusal names the pin the row carries (two pins, an agent that takes none), so a person who may only
 *  manage the trigger is told it is the owner's to change and learns nothing of the pin from a refusal. */
export async function refuseEditedAgent(
  ctx: TaskCtx,
  task: Doc<"agent_tasks">,
  patch: Record<string, unknown>,
  actor: { userId: Id<"users">; source: "cli" | "web"; person?: boolean },
): Promise<void> {
  const keys = ["agent_type", "mode", "cc_account", "claude_profile", "agent_definition"].filter((k) => k in patch);
  if (keys.length === 0) return;
  // Who may change it is asked of every key the edit names, not only the ones that move: an unchanged value dropped
  // before the question would tell a teammate whether a guess at the pin or the definition was right. The owner's own
  // restated value changes nothing and is not an edit.
  if (actor.person) await assertMayRewrite(ctx, task, keys, actor.userId);
  await refuseTaskAgentFor(ctx, task.user_id, { ...task, ...patch, existing: !["agent_type", "mode", "agent_definition"].some((k) => k in patch) } as never, actor.source === "web", actor.userId);
}

/** A failed run's detail as the arming session reads it, which a team may see: a pin failure names the owner's
 *  account or profile and the accounts they saved, so it says only that the pin was not available. The trigger's own
 *  log keeps the names (only its owner reads it, `runSummaryForOthers` words it for everyone else). */
export function failureForArmingSession(task: Pick<Doc<"agent_tasks">, "cc_account" | "claude_profile">, detail: string | undefined): string | undefined {
  if (failureNamesDefinition(detail)) return "the agent definition this trigger names was not available";
  return detail && runSummaryForOthers(detail, task, true) !== detail ? "the account or profile this trigger is pinned to was not available" : detail;
}
