import { expect, test } from "bun:test";
import { formRefusal } from "./triggerFormCheck";

// The form judges what it is about to save, and an edit that leaves agent, mode and pin alone is not judged (the server
// keeps a row that was fine editable). A read-only codex row from before the fence existed keeps running as it is.
const codexReadOnly = { agent: "codex", mode: "propose" } as any;
const none = { before: {}, after: {} };

test("an edit that moves none of agent, mode or pin is not judged, even on a choice that could not be made now", () => {
  expect(formRefusal(codexReadOnly, codexReadOnly, none, { isEdit: true, storedAgent: "codex" })).toBeNull();
  expect(formRefusal(codexReadOnly, codexReadOnly, none, { isEdit: false })).toContain("cannot be read-only");
});

test("a pin that moved is judged against the agent that stayed", () => {
  expect(formRefusal(codexReadOnly, codexReadOnly, { before: {}, after: { cc_account: "work" } }, { isEdit: true, storedAgent: "codex" })).toContain("take no Claude account");
  expect(formRefusal(codexReadOnly, codexReadOnly, { before: { cc_account: "work" }, after: { cc_account: "home" } }, { isEdit: true, storedAgent: "codex" })).toContain("take no Claude account");
  expect(formRefusal(codexReadOnly, codexReadOnly, { before: { claude_profile: "p" }, after: { claude_profile: "q" } }, { isEdit: true, storedAgent: "codex" })).toContain("take no Claude provider profile");
});

test("the old read-only codex row stays valid while its agent and mode stay, whatever the pin does", () => {
  expect(formRefusal(codexReadOnly, codexReadOnly, { before: { cc_account: "work" }, after: {} }, { isEdit: true, storedAgent: "codex" })).toBeNull();
});

test("it is not kept for an agent or a mode the person moved to", () => {
  // the agent moved to codex while read-only: a new choice, not the old row
  expect(formRefusal({ agent: "claude", mode: "propose" } as any, codexReadOnly, none, { isEdit: true, storedAgent: "codex" })).toContain("cannot be read-only");
  // the mode moved to read-only on a codex row that applied
  expect(formRefusal({ agent: "codex", mode: "apply" } as any, codexReadOnly, none, { isEdit: true, storedAgent: "codex" })).toContain("cannot be read-only");
});
