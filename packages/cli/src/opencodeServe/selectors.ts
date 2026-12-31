// Who may run without a terminal, what the launch argv of the terminal means for a server session, and what the
// server cannot do. Pure (the version read is injected), so every table here has a test.

import { opencodeMajorVersion } from "../opencodeProfileCli.js";

// ── 2.x only ─────────────────────────────────────────────────────────────────

export const OPENCODE_1X_WHY = "No terminal needs OpenCode 2 or newer. This OpenCode is version 1, so the session runs in the terminal.";

/** Why this OpenCode cannot run a session without a terminal, or null when it can. `stdout` is `opencode --version`, null when it could not be run. */
export function serveRefusal(stdout: string | null): string | null {
  if (stdout === null) return "OpenCode did not say which version it is, so the session runs in the terminal.";
  const major = opencodeMajorVersion(stdout);
  if (major === null) return "OpenCode did not say which version it is, so the session runs in the terminal.";
  return major < 2 ? OPENCODE_1X_WHY : null;
}

/** The one major version whose routes this client speaks (read from OpenCode 2.5.1's protocol package). */
export const SERVE_MAJOR = 2;

/**
 * A server we adopted keeps the version it started with until its last session leaves, while the OpenCode on disk may
 * have been updated since. A call made for one major version is never sent to a server of another: same major means the
 * same routes, anything else (or a server that did not say) leaves the session in the terminal, with the reason.
 * `binaryStdout` is `opencode --version` and `serverVersion` is what the server itself reported at start.
 */
export function dialectRefusal(binaryStdout: string | null, serverVersion: string | undefined): string | null {
  const binary = binaryStdout === null ? null : opencodeMajorVersion(binaryStdout);
  if (binary !== null && binary !== SERVE_MAJOR) return `This Codecast runs OpenCode ${SERVE_MAJOR} without a terminal, and this OpenCode is version ${binary}, so the session runs in the terminal.`;
  const server = serverVersion === undefined ? null : opencodeMajorVersion(serverVersion);
  if (server === null) return "The OpenCode server this machine runs did not say which version it is, so the session runs in the terminal.";
  if (server !== SERVE_MAJOR) return `The OpenCode server this machine runs is version ${server}, not ${SERVE_MAJOR}, so the session runs in the terminal.`;
  return null;
}

// ── The terminal's launch argv, read for a server session ────────────────────

export interface ParsedOpencodeArgs {
  /** `-m provider/model[:variant]` */
  model?: { providerID: string; id: string; variant?: string };
  agent?: string;
  /** `--auto` (and its hidden spellings): answer every permission request that is not marked required. */
  auto: boolean;
}

const AUTO_FLAGS = new Set(["--auto", "--yolo", "--dangerously-skip-permissions"]);

/** The model of a `provider/model` key, or null for anything else. A variant rides after a colon. */
export function parseModelKey(key: string): ParsedOpencodeArgs["model"] | null {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return null;
  const rest = key.slice(slash + 1);
  const colon = rest.lastIndexOf(":");
  const id = colon > 0 ? rest.slice(0, colon) : rest;
  const variant = colon > 0 ? rest.slice(colon + 1) : undefined;
  return { providerID: key.slice(0, slash), id, ...(variant ? { variant } : {}) };
}

/** Read the argv the tmux launch would use (launchCommand.ts), so the two cannot drift on model, agent or permissions. */
export function parseOpencodeArgs(args: string[]): ParsedOpencodeArgs {
  const out: ParsedOpencodeArgs = { auto: false };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    if (AUTO_FLAGS.has(flag)) { out.auto = true; continue; }
    if (flag === "-m" || flag === "--model" || flag === "--agent") {
      const value = eq > 0 ? raw.slice(eq + 1) : args[++i];
      if (value === undefined) continue;
      if (flag === "--agent") out.agent = value;
      else out.model = parseModelKey(value) ?? out.model;
    }
  }
  return out;
}

/**
 * How the terminal's permission settings reach a server session. OpenCode has no permission modes of its own for
 * codecast to pass: in 2.x `--auto` is the CLIENT's doing (the TUI answers `once` to every request whose metadata is
 * not `required: true`, crates/tui/src/routes/session/permission.rs), and the server only asks. So:
 *
 *   terminal launch                         server session
 *   --auto (codecast's default launch)      the host answers `once` to each request not marked required;
 *                                           a required one opens the usual card
 *   (the terminal has no other launch:      buildLaunchArgs adds --auto to every OpenCode pane, and the pane's mode
 *    set_permission_mode presses a Claude    cannot be changed from the app)
 *    footer key and cannot move OpenCode's)
 *   mode "bypassPermissions" (the app)      as --auto
 *   mode "default" (the app)                every request opens a card: the one place a server session can do what a
 *                                           terminal one cannot, since the terminal cannot be switched off auto
 *   any other mode (plan, acceptEdits, ...) refused with the reason: OpenCode has no such mode, as the terminal
 *                                           cannot reach one either
 */
export const PERMISSION_MODE_AUTO = "bypassPermissions";
export const PERMISSION_MODE_ASK = "default";

export function permissionModeFor(auto: boolean): string {
  return auto ? PERMISSION_MODE_AUTO : PERMISSION_MODE_ASK;
}

/** The auto setting a mode asks for, or an error text naming why OpenCode cannot take it. */
export function autoForMode(mode: string): { auto: boolean } | { error: string } {
  if (mode === PERMISSION_MODE_AUTO) return { auto: true };
  if (mode === PERMISSION_MODE_ASK) return { auto: false };
  return { error: `OpenCode has no "${mode}" mode: it asks about each request, or approves them all` };
}

/** A request the person must answer even in auto: the server marks it. */
export const isRequired = (metadata: Record<string, unknown> | undefined): boolean => metadata?.required === true;

// ── What the server cannot do ────────────────────────────────────────────────

/**
 * Slash commands of OpenCode's terminal UI that a message sent through the server cannot run: the server has no route
 * that does what they do for a person (they open the TUI's own dialogs, change its screen, or leave it), and sent as
 * text they would reach the model as prose. Read from the TUI's command list in OpenCode 2.5.1 and 1.x; a command
 * missing here is sent as the text it is, and a custom command a person defined is looked up on the server (see
 * unsupportedCommand).
 */
export const TERMINAL_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "help", "new", "clear", "sessions", "resume", "continue", "models", "agents", "themes", "editor", "init", "connect",
  "share", "unshare", "undo", "redo", "compact", "summarize", "export", "thinking", "details", "timeline", "fork",
  "copy", "rename", "mcps", "status", "skills", "variants", "timestamps", "exit", "quit", "q", "tools", "sidebar",
]);

const SLASH = /^\/([A-Za-z][\w-]*)(?:\s|$)/;

/** The command a message starts with, lower-cased, or null for a message that is not one. */
export function slashCommandOf(text: string): string | null {
  const m = SLASH.exec(text.trimStart());
  return m ? m[1]!.toLowerCase() : null;
}

/** The sentence a person sees when the message is a command the server cannot run, or null when it can be sent. `custom` are the server's own command names. */
export function unsupportedCommand(text: string, custom: ReadonlySet<string> = new Set()): string | null {
  const name = slashCommandOf(text);
  if (!name) return null;
  if (TERMINAL_ONLY_COMMANDS.has(name)) return `/${name} runs only in OpenCode's terminal: the server has no way to do it. Switch this session to Terminal to use it.`;
  if (custom.has(name)) return `/${name} is a command of yours that OpenCode runs only in its terminal from here. Switch this session to Terminal to use it.`;
  return null;
}
