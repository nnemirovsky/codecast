import { expect, test } from "bun:test";
import { projectCurrentUserMetadata } from "./smallViewContracts";

// The current-user view the settings pages read drops every field it does not list: an agent whose row is not listed
// reads as "no terminal off" on every page that draws it.
test("the current user keeps each agent's own No terminal choice, next to Claude's", () => {
  const user = { _id: "u1", claude_backend: "sdk", agent_backends: { opencode: "sdk" }, password_hash: "never" };
  expect(projectCurrentUserMetadata(user)).toEqual({ _id: "u1", claude_backend: "sdk", agent_backends: { opencode: "sdk" } });
});
