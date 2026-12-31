// What the terminal's launch means for a server session, which OpenCode may run without a terminal, and what the server
// cannot do. Pure tables.
import { describe, expect, test } from "bun:test";
import {
  autoForMode, dialectRefusal, isRequired, OPENCODE_1X_WHY, parseModelKey, parseOpencodeArgs, permissionModeFor,
  serveRefusal, slashCommandOf, TERMINAL_ONLY_COMMANDS, unsupportedCommand,
} from "./selectors.js";
import { buildLaunchArgs } from "../launchCommand.js";

describe("2.x only", () => {
  test("1.x and an unreadable version run in the terminal, with the reason", () => {
    expect(serveRefusal("opencode v1.18.3\n")).toBe(OPENCODE_1X_WHY);
    expect(serveRefusal("1.2.3")).toBe(OPENCODE_1X_WHY);
    expect(serveRefusal(null)).toContain("did not say which version");
    expect(serveRefusal("garbage")).toContain("did not say which version");
    expect(serveRefusal("opencode v2.5.1")).toBeNull();
  });

  test("a server of the same major speaks the same dialect, however old it is next to the binary on disk", () => {
    expect(dialectRefusal("2.6.6", "2.5.1")).toBeNull();
    expect(dialectRefusal("opencode v2.5.1", "2.6.6")).toBeNull();
  });

  test("a server of another major, or one that did not say, is never sent this client's calls", () => {
    expect(dialectRefusal("2.6.6", "1.18.3")).toContain("server this machine runs is version 1");
    expect(dialectRefusal("2.6.6", undefined)).toContain("did not say which version");
    expect(dialectRefusal("2.6.6", "nonsense")).toContain("did not say which version");
    // The binary on disk moved past what this client speaks: the server (still 2.x) is not mixed with its calls.
    expect(dialectRefusal("3.0.0", "2.5.1")).toContain("OpenCode is version 3");
    // Each reads as a whole sentence, so the caller's own sentence can follow it.
    for (const text of [dialectRefusal("3.0.0", "2.5.1"), dialectRefusal("2.6.6", "1.18.3"), dialectRefusal("2.6.6", undefined)]) expect(text).toMatch(/[a-z0-9]\.$/);
  });
});

describe("the terminal's launch read for a server session", () => {
  test("codecast's terminal launch is always --auto, and the server session reads the same argv", () => {
    for (const configuredArgs of ["", "-m anthropic/claude-x", "--auto"]) {
      const { binaryArgs } = buildLaunchArgs({ agentType: "opencode", configuredArgs, permFlags: null, defaultFlags: null });
      expect(binaryArgs.filter((a) => a === "--auto")).toHaveLength(1);
      expect(parseOpencodeArgs(binaryArgs).auto).toBe(true);
    }
    expect(parseOpencodeArgs(["-m", "anthropic/claude-x:high", "--agent", "build", "--auto"])).toEqual({ auto: true, agent: "build", model: { providerID: "anthropic", id: "claude-x", variant: "high" } });
    expect(parseOpencodeArgs([])).toEqual({ auto: false });
    expect(parseOpencodeArgs(["--yolo"]).auto).toBe(true);
    expect(parseOpencodeArgs(["--model=openai/gpt-x"]).model).toEqual({ providerID: "openai", id: "gpt-x" });
  });

  test("each permission mode the app can set means what it means in the terminal, or says why not", () => {
    expect(autoForMode("bypassPermissions")).toEqual({ auto: true });
    expect(autoForMode("default")).toEqual({ auto: false });
    for (const mode of ["plan", "acceptEdits", "auto", "dontAsk"]) expect(autoForMode(mode)).toEqual({ error: expect.stringContaining(`OpenCode has no "${mode}" mode`) });
    expect(permissionModeFor(true)).toBe("bypassPermissions");
    expect(permissionModeFor(false)).toBe("default");
  });

  test("only a request the server marks required is a card in auto", () => {
    expect(isRequired({ required: true })).toBe(true);
    expect(isRequired({ required: "yes" })).toBe(false);
    expect(isRequired(undefined)).toBe(false);
    expect(isRequired({})).toBe(false);
  });

  test("a model key without a provider is not a model", () => {
    expect(parseModelKey("claude-x")).toBeNull();
    expect(parseModelKey("/x")).toBeNull();
    expect(parseModelKey("a/")).toBeNull();
  });
});

describe("what the server cannot do", () => {
  test("every terminal-only command is refused by name with the way out", () => {
    for (const name of TERMINAL_ONLY_COMMANDS) expect(unsupportedCommand(`/${name} now`)).toContain(`/${name} does not work in a session without a terminal yet`);
  });

  test("a message that is not a command, or a command the server runs, is sent", () => {
    expect(unsupportedCommand("undo my last edit please")).toBeNull();
    expect(unsupportedCommand("/review the diff")).toBeNull();
    expect(unsupportedCommand("see /undo")).toBeNull();
    expect(slashCommandOf("  /Undo")).toBe("undo");
    expect(slashCommandOf("/")).toBeNull();
  });

  test("a custom command the server cannot run says so once it is known", () => {
    expect(unsupportedCommand("/mine", new Set(["mine"]))).toContain("/mine is a command of yours");
  });
});
