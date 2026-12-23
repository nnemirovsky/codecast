import { describe, expect, it } from "bun:test";
import { LOCAL_AGENT_CLIENTS } from "./agentClients";
import {
  TRIGGER_CLIENT_SUPPORT,
  triggerAgentLabel,
  triggerAgentNotes,
  triggerPinLabel,
  triggerAgentRefusal,
  triggerRefusalOf,
  triggerClientOf,
  triggerNeedsNewDaemon,
  scheduleRestated,
  restoredSchedule,
  triggerAgentFact,
  failureNamesDefinition,
  definitionGoneReason,
  runSummaryForOthers,
  PIN_NEVER_FALLS_BACK,
  triggerRunCanWrite,
  triggerSessionBound,
  triggerAgentOf,
  triggerDefinitionOf,
} from "./triggerAgent";

describe("trigger client support", () => {
  it("has a row for every local client and none for anything else", () => {
    expect(Object.keys(TRIGGER_CLIENT_SUPPORT).sort()).toEqual(Object.keys(LOCAL_AGENT_CLIENTS).sort());
  });

  it("reads an unset agent as claude and the stored spellings as claude", () => {
    expect(triggerClientOf(undefined)).toBe("claude");
    expect(triggerClientOf("")).toBe("claude");
    expect(triggerClientOf("claude_code")).toBe("claude");
    expect(triggerClientOf("cowork")).toBe("claude");
    expect(triggerClientOf("opencode")).toBe("opencode");
    expect(triggerClientOf("codecast")).toBeNull();
    expect(triggerClientOf("toString")).toBeNull();
  });
});

describe("triggerAgentRefusal", () => {
  it("lets every client run unpinned in apply mode", () => {
    for (const agent of Object.keys(TRIGGER_CLIENT_SUPPORT)) expect(triggerAgentRefusal({ agent_type: agent, mode: "apply" })).toBeNull();
  });

  it("names the clients when the agent is unknown", () => {
    expect(triggerAgentRefusal({ agent_type: "nope" })).toContain("opencode");
  });

  it("refuses an account or a profile on an agent that cannot take one", () => {
    expect(triggerAgentRefusal({ agent_type: "codex", cc_account: "work" })).toContain("codex runs take no Claude account");
    expect(triggerAgentRefusal({ agent_type: "opencode", claude_profile: "claude-go" })).toContain("take no Claude provider profile");
    expect(triggerAgentRefusal({ agent_type: "claude", cc_account: "work" })).toBeNull();
    expect(triggerAgentRefusal({ agent_type: "claude", claude_profile: "claude-go" })).toBeNull();
  });

  it("refuses an account and a profile together, and a name that is neither", () => {
    expect(triggerAgentRefusal({ agent_type: "claude", cc_account: "work", claude_profile: "claude-go" })).toContain("one of --account and --profile");
    expect(triggerAgentRefusal({ agent_type: "claude", cc_account: "a b" })).toContain("not an account name");
    expect(triggerAgentRefusal({ agent_type: "claude", claude_profile: "Claude Go" })).toContain("not a profile id");
  });

  it("refuses a read-only run on a client with no fence, but lets a codex trigger that exists keep running", () => {
    expect(triggerAgentRefusal({ agent_type: "cursor", mode: "propose" })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "propose" })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true })).toBeNull();
    // The exception is the row's own: the agent a definition picks, or none stored, never takes it.
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: null, mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "cursor", storedAgent: "cursor", mode: "propose", existing: true })).not.toBeNull();
    expect(triggerAgentRefusal({ agent_type: "claude", mode: "propose" })).toBeNull();
  });
});

describe("triggerAgentNotes", () => {
  it("says what a client without a session id up front gives up", () => {
    expect(triggerAgentNotes({ agent_type: "gemini" }).join(" ")).toContain("starts over at its next firing");
    expect(triggerAgentNotes({ agent_type: "claude" })).toEqual([]);
  });

  it("says what a definition loses on a client", () => {
    const notes = triggerAgentNotes({ agent_type: "cursor", agent_definition: "reviewer" }).join(" ");
    expect(notes).toContain("prompt");
    expect(triggerAgentNotes({ agent_type: "pi", agent_definition: "reviewer" }).join(" ")).not.toContain("system prompt flag");
  });
});

describe("a definition's limits", () => {
  it("count as the run's own: a read-only definition needs a fence, a tool list needs a client that holds it", () => {
    expect(triggerAgentRefusal({ agent_type: "codex", definition: { name: "auditor", mode: "propose" } })).toContain('the definition "auditor" is read-only');
    // A Codex row stored before the check as read-only keeps running (its launch says it is not fenced). A new add or an
    // update to codex does not get that, and neither does a read-only definition put over the row since.
    const stored = { agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true };
    expect(triggerAgentRefusal(stored)).toBeNull();
    expect(triggerAgentRefusal({ ...stored, definition: { name: "a", mode: "propose" } })).toContain('the definition "a" is read-only');
    // A tool list, or a definition that is read-only on a trigger that was not, is no part of what ran before.
    expect(triggerAgentRefusal({ ...stored, definition: { name: "a", tools: ["Read"] } })).toContain("no tool allowlist");
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "apply", existing: true, definition: { name: "a", mode: "propose" } })).toContain("is read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", definition: { name: "a", mode: "propose" } })).not.toBeNull();
    expect(triggerAgentRefusal({ agent_type: "cursor", existing: true, definition: { name: "a", mode: "propose" } })).not.toBeNull();
    expect(triggerAgentRefusal({ agent_type: "claude", definition: { name: "a", mode: "propose", tools: ["Read"], disallowed_tools: ["Bash"] } })).toBeNull();
    expect(triggerAgentRefusal({ agent_type: "cursor", definition: { tools: ["Read"] } })).toContain("no tool allowlist");
    expect(triggerAgentRefusal({ agent_type: "pi", definition: { tools: ["read"] } })).toBeNull();
    expect(triggerAgentRefusal({ agent_type: "pi", definition: { disallowed_tools: ["bash"] } })).toContain("no tool denylist");
  });

  it("note what is only a preference", () => {
    expect(triggerAgentNotes({ agent_type: "gemini", agent_definition: "d", definition: { subagents: [{}] } }).join(" ")).toContain("helpers");
    expect(triggerAgentNotes({ agent_type: "claude", agent_definition: "d", definition: { subagents: [{}] } }).join(" ")).not.toContain("helpers");
  });
});

describe("triggerAgentLabel", () => {
  it("names the client, the model and the pin", () => {
    expect(triggerAgentLabel({})).toBe("claude/default");
    expect(triggerAgentLabel({ agent_type: "opencode", model: "anthropic/claude-sonnet-4" })).toBe("opencode/anthropic/claude-sonnet-4");
    expect(triggerAgentLabel({ agent_type: "claude", cc_account: "work" })).toBe("claude/default (account work)");
    expect(triggerAgentLabel({ agent_type: "claude", claude_profile: "claude-go" })).toBe("claude/default (profile claude-go)");
    expect(triggerAgentLabel({ agent_definition: "scout" })).toBe("as scout/default");
    expect(triggerAgentLabel({ agent_type: "codecast" })).toBe("codecast");
    expect(triggerPinLabel({})).toBeUndefined();
  });
});

describe("triggerNeedsNewDaemon", () => {
  it("is false for what every daemon launches and true for pins and the newer clients", () => {
    expect(triggerNeedsNewDaemon({})).toBe(false);
    expect(triggerNeedsNewDaemon({ agent_type: "codex" })).toBe(false);
    expect(triggerNeedsNewDaemon({ agent_type: "claude_code" })).toBe(false);
    expect(triggerNeedsNewDaemon({ agent_type: "opencode" })).toBe(true);
    expect(triggerNeedsNewDaemon({ cc_account: "work" })).toBe(true);
    expect(triggerNeedsNewDaemon({ claude_profile: "claude-go" })).toBe(true);
  });
});

describe("what a tool allowlist does on each client", () => {
  it("says the allowlist is enforced only on pi, and that claude only pre-approves", () => {
    const refusal = triggerAgentRefusal({ agent_type: "cursor", definition: { name: "reader", tools: ["Read"] } })!;
    expect(refusal).toContain('"reader"');
    expect(refusal).toContain("only pi enforces an allowlist");
    expect(refusal).toContain("on claude the allowed tools only pre-approve");
    expect(refusal).not.toContain("run it as claude");
    expect(triggerAgentRefusal({ agent_type: "claude", definition: { tools: ["Read"] } })).toBeNull();
    expect(triggerAgentNotes({ agent_type: "claude", agent_definition: "reader", definition: { tools: ["Read"] } }).join(" ")).toContain("pre-approved, not as a limit");
    expect(triggerAgentNotes({ agent_type: "pi", agent_definition: "reader", definition: { tools: ["Read"] } }).join(" ")).not.toContain("pre-approved");
  });
});

describe("triggerRefusalOf", () => {
  const choices = [
    { agent_type: "nope" },
    { agent_type: "claude", cc_account: "work", claude_profile: "claude-go" },
    { agent_type: "codex", cc_account: "work" },
    { agent_type: "claude", cc_account: "a b" },
    { agent_type: "opencode", claude_profile: "claude-go" },
    { agent_type: "claude", claude_profile: "Claude Go" },
    { agent_type: "codex", mode: "propose" },
    { agent_type: "codex", mode: "apply", definition: { name: "scout", mode: "propose" } },
    { agent_type: "cursor", mode: "apply", definition: { name: "scout", tools: ["Read"] } },
    { agent_type: "cursor", mode: "apply", definition: { name: "scout", disallowed_tools: ["Bash"] } },
  ];

  it("says each refusal as a kind, with the command line's sentence unchanged and a plain one that names no flag or command", () => {
    const kinds = choices.map((c) => triggerRefusalOf(c)!.kind);
    expect(kinds).toEqual(["unknown_agent", "two_pins", "account_client", "account_name", "profile_client", "profile_name", "read_only_client", "definition_read_only", "tools_client", "denylist_client"]);
    for (const c of choices) {
      const r = triggerRefusalOf(c)!;
      expect(r.cli).toBe(triggerAgentRefusal(c)!);
      expect(r.plain).not.toMatch(/--|cast |\bsee cast\b/);
      expect(r.plain.length).toBeGreaterThan(10);
    }
    expect(triggerRefusalOf({ agent_type: "codex", cc_account: "work" })!.plain).toBe("codex runs take no Claude account. Remove the account, or run it as claude");
  });

  it("is null for what runs", () => {
    expect(triggerRefusalOf({ agent_type: "claude", cc_account: "work", mode: "propose" })).toBeNull();
  });
});

describe("scheduleRestated", () => {
  const NOW = 1_000_000;
  const live = { status: "scheduled", schedule_type: "recurring", interval_ms: 3600_000, run_at: NOW + 60_000 };
  it("holds for a scheduled trigger whose next run is ahead and whose cadence is stated again", () => {
    expect(scheduleRestated(live, { schedule_type: "recurring", interval_ms: 3600_000 }, NOW)).toBe(true);
    expect(scheduleRestated({ ...live, schedule_type: "once", interval_ms: undefined }, { schedule_type: "once" }, NOW)).toBe(true);
  });
  it("does not hold for another interval, another kind of schedule or no schedule", () => {
    expect(scheduleRestated(live, { schedule_type: "recurring", interval_ms: 7200_000 }, NOW)).toBe(false);
    expect(scheduleRestated(live, { schedule_type: "once" }, NOW)).toBe(false);
    expect(scheduleRestated(live, {}, NOW)).toBe(false);
  });
  it("never holds for an event schedule: its filter is the server's to resolve again", () => {
    expect(scheduleRestated({ status: "scheduled", schedule_type: "event", run_at: NOW + 60_000 }, { schedule_type: "event" }, NOW)).toBe(false);
  });
  it("does not hold for a paused trigger, one with no run time, or one whose run time has passed", () => {
    const args = { schedule_type: "recurring", interval_ms: 3600_000 };
    expect(scheduleRestated({ ...live, status: "paused" }, args, NOW)).toBe(false);
    expect(scheduleRestated({ ...live, run_at: undefined }, args, NOW)).toBe(false);
    expect(scheduleRestated({ ...live, run_at: NOW - 1 }, args, NOW)).toBe(false);
  });
});

describe("restoredSchedule", () => {
  const NOW = 1_000_000;
  const live = { status: "scheduled", schedule_type: "recurring" };
  it("brings a once time back as it is when it is ahead", () => {
    const args = { schedule_type: "once", run_at: NOW + 1 };
    expect(restoredSchedule(live, args, NOW)).toEqual({ args, pause: false });
  });
  it("pauses a scheduled trigger whose once time is not ahead, however long ago it was due, and keeps the time", () => {
    for (const run_at of [NOW, NOW - 1, NOW - 86_400_000]) {
      const args = { schedule_type: "once", run_at };
      expect(restoredSchedule(live, args, NOW)).toEqual({ args, pause: true });
    }
  });
  it("takes a missing once time as now, so a redo of 'now' pauses instead of running", () => {
    expect(restoredSchedule(live, { schedule_type: "once" }, NOW)).toEqual({ args: { schedule_type: "once", run_at: NOW }, pause: true });
  });
  it("keeps a paused once trigger paused without pausing it again", () => {
    const args = { schedule_type: "once", run_at: NOW - 5 };
    expect(restoredSchedule({ status: "paused", schedule_type: "once" }, args, NOW)).toEqual({ args, pause: false });
  });
  it("judges nothing for a restore that names no schedule: a title, an agent, a pin or a mode", () => {
    for (const task of [{ status: "scheduled", schedule_type: "once" }, { status: "paused", schedule_type: "once" }, live, { status: "scheduled", schedule_type: "event" }]) {
      const args = { title: "x", agent_type: "claude", cc_account: "" } as { schedule_type?: string; interval_ms?: number; run_at?: number };
      expect(restoredSchedule(task, args, NOW)).toEqual({ args, pause: false });
      expect(restoredSchedule(task, args, NOW).args).toBe(args);
    }
  });
  it("keeps a recurring run time that is still ahead", () => {
    const args = { schedule_type: "recurring", interval_ms: 60_000, run_at: NOW + 5 };
    expect(restoredSchedule(live, args, NOW)).toEqual({ args, pause: false });
    // more than one interval ahead (a weekly time put back on an hourly cadence) is still ahead
    const far = { schedule_type: "recurring", interval_ms: 3_600_000, run_at: NOW + 5 * 86_400_000 };
    expect(restoredSchedule(live, far, NOW)).toEqual({ args: far, pause: false });
  });
  it("takes the next slot of the old cadence for a recurring run time that has passed, never now or a run", () => {
    const every = 3_600_000;
    for (const at of [NOW, NOW - 1, NOW - 2 * every, NOW - 2 * every - 5]) {
      const out = restoredSchedule(live, { schedule_type: "recurring", interval_ms: every, run_at: at }, NOW);
      expect(out.args.run_at! > NOW).toBe(true);
      expect(out.args.run_at! - at).toBe(Math.ceil((NOW - at + 1) / every) * every);
      expect(out.pause).toBe(false);
    }
  });
  it("arms a recurring schedule with no run time one interval from now (the server's rule), and an event one has none", () => {
    expect(restoredSchedule(live, { schedule_type: "recurring", interval_ms: 60_000 }, NOW).args.run_at).toBeUndefined();
    expect(restoredSchedule(live, { schedule_type: "event", run_at: NOW + 9 }, NOW).args.run_at).toBeUndefined();
  });
});

describe("triggerAgentFact", () => {
  it("names the agent a trigger's spawned runs start, and none for a bound trigger's definition", () => {
    expect(triggerAgentFact({ agent_type: "codex" })).toContain("codex");
    expect(triggerAgentFact({ agent_definition: "auditor" })).toContain("as auditor");
    expect(triggerAgentFact({ agent_definition: "auditor", originating_conversation_id: "c" })).toBeNull();
    expect(triggerAgentFact({ agent_type: "codex", agent_definition: "auditor", role_id: "r" })).toContain("codex");
    expect(triggerAgentFact({})).toBeNull();
  });
});

describe("what a run can do", () => {
  it("is read-only when the trigger says so or its definition does, and writes only when neither does", () => {
    expect(triggerRunCanWrite({ mode: "apply" })).toBe(true);
    expect(triggerRunCanWrite({ mode: "propose" })).toBe(false);
    expect(triggerRunCanWrite({ mode: "apply", definition: { mode: "propose" } })).toBe(false);
    expect(triggerRunCanWrite({ mode: "apply", definition: { mode: "apply" } })).toBe(true);
    expect(triggerRunCanWrite({})).toBe(false);
    expect(triggerRunCanWrite({ mode: "apply", definition_private_mode: "propose" })).toBe(false); // a private definition, told as its mode alone
    expect(triggerRunCanWrite({ mode: "apply", definition_private_mode: "apply" })).toBe(true);
  });
  it("lets a trigger that runs inside a session write whatever its mode says, and a hosted routine's home is not one", () => {
    expect(triggerSessionBound({ originating_conversation_id: "c" })).toBe(true);
    expect(triggerSessionBound({ role_id: "r" })).toBe(true);
    expect(triggerSessionBound({ project_id: "p" })).toBe(true);
    expect(triggerSessionBound({ project_id: "p", project_spawn: true })).toBe(false);
    expect(triggerSessionBound({ hosted_home: true, originating_conversation_id: "c" })).toBe(false);
    expect(triggerRunCanWrite({ mode: "apply", definition: { mode: "propose" }, originating_conversation_id: "c" })).toBe(true);
    expect(triggerRunCanWrite({ mode: "propose", originating_conversation_id: "c" })).toBe(true);
    expect(triggerRunCanWrite({ mode: "propose", hosted_home: true, originating_conversation_id: "c" })).toBe(false);
  });
  it("runs on the agent the trigger names, else the one its definition names", () => {
    expect(triggerAgentOf({ agent_type: "codex", definition: { agent: "claude" } })).toBe("codex");
    expect(triggerAgentOf({ definition: { agent: "opencode" } })).toBe("opencode");
    expect(triggerAgentOf({})).toBeUndefined();
    expect(triggerAgentOf({ definition: { agent: "opencode" }, originating_conversation_id: "c" })).toBeUndefined();
    expect(triggerDefinitionOf({ definition: { mode: "propose" }, role_id: "r" })).toBeUndefined();
    expect(triggerDefinitionOf({ definition: { mode: "propose" } })).toEqual({ mode: "propose" });
  });
});

describe("a failure that names an agent definition, as someone but the owner reads it", () => {
  const WORDS = 'could not read agent definition "secret.def" (offline), so the run did not start without it';
  it("is worded without the name whatever the name is and whichever sentence names it", () => {
    for (const name of ["secret.def", "a b", "x+y(z)", "[a-z]*", "$1"]) {
      for (const said of [`Failed: ${definitionGoneReason(name)}`, `Failed: codex runs cannot be read-only and the definition "${name}" is read-only`, `Failed: pi takes no tool denylist, so the limits of the definition "${name}" cannot hold`, `Failed: could not read agent definition "${name}" (boom ${name}), so the run did not start without it`]) {
        expect(failureNamesDefinition(said)).toBe(true);
        const out = runSummaryForOthers(said)!;
        expect(out).not.toContain(name);
        expect(out).toContain("agent definition this trigger names was not available");
        expect(out).not.toContain("read-only");
      }
    }
    expect(runSummaryForOthers(WORDS)).not.toContain("secret.def");
  });
  it("leaves another failure, and a bare mention of a definition, as they are", () => {
    expect(runSummaryForOthers("Failed: the run timed out")).toBe("Failed: the run timed out");
    expect(failureNamesDefinition("Failed: the definition is read-only")).toBe(false);
    const wentWell = 'Checked the schema: the type definition "TriggerRow" is unused, and definition "x" was renamed';
    expect(failureNamesDefinition(wentWell)).toBe(false);
    expect(runSummaryForOthers(wentWell)).toBe(wentWell);
    expect(failureNamesDefinition(undefined)).toBe(false);
  });
  it("words a failed run's pin failure for others, and leaves a good run that quotes a name alone", () => {
    const saved = 'Failed: no saved account named "acme-billing" on this machine (saved: home, work)';
    expect(runSummaryForOthers(saved, { cc_account: "acme-billing" })).not.toContain("acme-billing");
    expect(runSummaryForOthers(saved, {}, true)).not.toContain("acme-billing");
    expect(runSummaryForOthers(`Failed: ${PIN_NEVER_FALLS_BACK}`, {}, true)).toContain("pinned");
    // a pin's name counts only as a whole quoted name, in a run that failed
    const goodRun = 'Reviewed 3 files for "work" and one for the work queue';
    expect(runSummaryForOthers(goodRun, { cc_account: "work" }, false)).toBe(goodRun);
    expect(runSummaryForOthers(goodRun, { cc_account: "work" }, true)).toBe('Reviewed 3 files for "…" and one for the … queue');
    // a failure that is none of the known sentences keeps its words and loses only the name
    expect(runSummaryForOthers('Failed: step "work" exited 1', { cc_account: "work" }, true)).toBe('Failed: step "…" exited 1');
    expect(runSummaryForOthers('Failed: step "build" exited 1', { cc_account: "work" }, true)).toBe('Failed: step "build" exited 1');
    // the name goes wherever it stands as a whole word: unquoted, in a path, in a message, and a name with a dot or a dash
    expect(runSummaryForOthers("Failed: account work is not logged in", { cc_account: "work" }, true)).toBe("Failed: account … is not logged in");
    expect(runSummaryForOthers("Failed: ENOENT: open '/Users/a/.codecast/cc-accounts/work/creds.json'", { cc_account: "work" }, true)).toBe("Failed: ENOENT: open '/Users/a/.codecast/cc-accounts/…/creds.json'");
    expect(runSummaryForOthers("Failed: network error, the job worked and rework: work.", { cc_account: "work" }, true)).toBe("Failed: network error, the job worked and rework: ….");
    expect(runSummaryForOthers("Failed: acme.io-billing x, acme-io-billing", { claude_profile: "acme.io-billing" }, true)).toBe("Failed: … x, acme-io-billing");
    expect(runSummaryForOthers("Failed: network went away while reading the work queue", { cc_account: "work" }, true)).toBe("Failed: network went away while reading the … queue");
    expect(runSummaryForOthers(saved, { cc_account: "acme-billing" }, false)).toBe(saved);
    // a row from before the flag is worded only for a whole sentence, never for a name it happens to quote
    expect(runSummaryForOthers(goodRun, { cc_account: "work" })).toBe(goodRun);
    expect(runSummaryForOthers(goodRun, { cc_account: "work" }, null)).toBe(goodRun);
  });
});
