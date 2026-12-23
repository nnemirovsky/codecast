import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { triggerAgentFact } from "@codecast/shared/contracts/triggerAgent";

// The phone says what a trigger runs as the web's page does: through the shared fact, which a session-bound trigger
// answers with no definition. Its own copy of the rule read the definition of a bound trigger.
test("a bound trigger names no agent from its definition, and the trigger's page asks the shared fact", () => {
  expect(triggerAgentFact({ agent_definition: "auditor", originating_conversation_id: "c" })).toBeNull();
  expect(triggerAgentFact({ agent_definition: "auditor" })).toContain("as auditor");
  const page = readFileSync(new URL("../app/trigger/[id].tsx", import.meta.url), "utf8");
  expect(page).toContain("`agent: ${triggerAgentFact(t)}`");
  expect(page).not.toMatch(/triggerAgentLabel\(/);
});
