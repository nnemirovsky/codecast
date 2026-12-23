// What a trigger's page and its confirm review say of how its runs go: one answer to "can it write" and "which agent", read
// from the row the way the form, the list and the phone read it.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { triggerAgentFact, triggerLedgerFacts } from "./triggerFacts";
import { TriggerReadOnlyChip } from "./TriggerReadOnlyChip";

const base = { schedule_type: "recurring", interval_ms: 86_400_000, mode: "apply", agent_type: "claude" };
const facts = (t: Record<string, unknown>) => triggerLedgerFacts({ ...base, ...t } as any, { title: "Sweep", cadence: "every day", project: null });
const chip = (t: Record<string, unknown>) => renderToStaticMarkup(<TriggerReadOnlyChip task={{ ...base, ...t } as any} />);

test("the chip and the ledger say read-only for the trigger's mode, a definition's, and a private definition's", () => {
  for (const t of [{ mode: "propose" }, { definition: { name: "a", mode: "propose" } }, { definition_private_mode: "propose" }]) {
    expect(chip(t)).toContain("read-only");
    expect(facts(t).applies).toBe(false);
  }
  expect(chip({})).toBe("");
  expect(facts({}).applies).toBe(true);
});

test("a trigger that runs inside a session can write, whatever its mode or definition says", () => {
  const bound = { originating_conversation_id: "c", mode: "propose", definition: { name: "a", mode: "propose" } };
  expect(chip(bound)).toBe("");
  expect(facts(bound).applies).toBe(true);
});

test("the agent is the one the trigger names, or its definition's, and a session's trigger follows no definition", () => {
  expect(triggerAgentFact({ agent_type: "codex", agent_definition: "a" })).toContain("codex");
  expect(triggerAgentFact({ agent_definition: "auditor" })).toContain("as auditor");
  expect(triggerAgentFact({ agent_definition: "auditor", originating_conversation_id: "c" })).toBeNull();
  expect(triggerAgentFact({})).toBeNull();
  expect(facts({ agent_type: undefined, agent_definition: "auditor", originating_conversation_id: "c" }).agent).toBeNull();
});

test("the pin reads as the owner's label, or as a pin only its owner can name", () => {
  expect(facts({ cc_account: "work" }).pin).toBe("account work");
  expect(facts({ pinned: true }).pin).toBe("Pinned by its owner");
  expect(facts({}).pin).toBeNull();
});
