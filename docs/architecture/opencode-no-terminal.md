# OpenCode without a terminal

A person can pick "No terminal" for OpenCode in Settings, Agents ("Sessions run in"). The session is then created, prompted, answered and stopped through an `opencode serve` this machine runs, and no tmux pane exists. It is off by default and works with OpenCode 2.x only. OpenCode 1.x keeps running in the terminal and the person is told why.

OpenCode's own database stays the transcript source. The server gives state, permission requests and control, never message bodies.

## Shape

An OpenCode session is a third kind of session in the direct host of [claude-sdk-backend.md](claude-sdk-backend.md): one `cast _claude-sdk-host` process per session, the same socket protocol, and the daemon's `ClaudeSdkBackend`. Every daemon call site that already asks `claudeSdkBackend.owns(conversation)` treats it the same way, which is why `daemon.ts` grew by no lines. Everything specific to OpenCode lives in `packages/cli/src/opencodeServe/` and is loaded by dynamic import.

| File | What it holds |
|---|---|
| `serverRecord.ts`, `serverProcess.ts` | the per-profile server: start, proof, leases, stop, boot sweep |
| `api.ts` | the 2.x routes codecast uses |
| `session.ts` | the session inside the host: sends, permissions, status, Stop |
| `ledger.ts` | the message id minted once per codecast message |
| `selectors.ts` | 2.x gate, launch argv and permission mapping, commands the server cannot run |
| `start.ts` | the daemon's start path and its fallback to the terminal |
| `testing/` | a fake `opencode` binary and a fake 2.x server, used by every test |

## One server per provider profile

A profile's server runs in that profile's environment (`opencodeProfileEnv`) and nothing of another profile's or of the machine's login. The machine without a profile has its own server. Servers are separate detached processes (a launchd job on macOS, a detached spawn elsewhere), never children of the daemon, so a daemon restart does not touch them.

The server listens on 127.0.0.1 only. Its password is made by codecast, kept in a 0600 file in a 0700 directory, handed to the child through its environment, and never on an argv, in a log or in the record.

### What the daemon adopts

After a restart the daemon (or a host) reuses a server only when it can prove it started it:

1. the record file exists and the recorded pid is alive,
2. the process start time of that pid equals the recorded one (a reused pid fails here),
3. the password it holds opens `GET /api/info` (a server that is not ours answers 401),
4. `/api/info` reports the recorded pid.

A server that fails 2 to 4 is never signalled. A new one is started beside it. A server that is ours but does not answer yet is waited for, never replaced.

### Races on one profile's server

A host starts per session, so several can ask for the same profile's server at once, and the last one can leave while another joins. Both sides run under one lock per profile (`lockFile.ts`, which steals a lock whose holder died): "read the record, adopt or start, write my lease" and "drop my lease, any left, stop". A joiner is therefore either seen by the leaver or starts a new server after the stop.

### Leases and stopping

Each session holds a lease file (its pid and start time). When the last live lease leaves, the server stops, unless `GET /api/session/active` shows a running turn, which a stop must not end. At daemon boot a sweep stops servers nobody holds a lease on and drops records of servers that are gone.

### A server that dies in a turn

Each session on it shows the failure once ("The OpenCode server stopped while this session was working. Send a message to carry on."). The next call from each host takes the profile lock and finds either the one new server the first of them started or starts it, so all of them end up on one. A host that reaches a replaced server while it believed a turn was running ends that turn as a failure, never as a success.

### OpenCode updated on disk while the server runs

An adopted server keeps the version it started with until its last session leaves. A session whose binary and server are the same major version (2) goes on. A session whose server or binary is another major version, or whose server did not say, stays in the terminal with the reason, and its lease is released. Codecast's calls are never sent to a server of a dialect it has not read.

## Sending a message exactly once

Each codecast message gets one OpenCode message id (`msg_` plus the shape OpenCode mints), written to a per-session ledger before anything is sent. OpenCode's `Session.prompt` treats the same id as the same message, so a retry, a host restart and a lost answer all name one message. The first step of every send is to ask whether OpenCode already has that id (the server, then the store). Only a definite answer counts: "found" settles the send, "refused" (a 4xx) is shown and never retried, and anything else is unknown and the same id is tried again later without a guess.

The terminal is a fallback only until the first message is accepted. After that a failure is shown to the person and the message is never sent to a second driver.

## Permissions

OpenCode has no permission modes of its own for codecast to pass. In 2.x `--auto` is the client's doing: the TUI answers `once` to every request whose metadata is not `required: true`, and the server only asks. Codecast's terminal launch always adds `--auto` (`buildLaunchArgs`) and the pane's mode cannot be changed from the app, because `set_permission_mode` presses a Claude footer key.

| Terminal | Server session |
|---|---|
| launch with `--auto` (always) | the host answers `once` to each request not marked required, a required one opens the usual card |
| (no such launch) | mode "default" in the app: every request opens a card |
| mode "bypassPermissions" in the app | as `--auto` |
| any other mode (plan, acceptEdits, auto, dontAsk) | refused with the reason, as the terminal cannot reach one either |

A card is answered once. A second or late answer finds nothing pending and is dropped, never sent. `permission.asked` is ephemeral, so the host also lists pending requests (`GET /api/session/:id/permission`, and the directory's list for a subagent's) when it starts and every four seconds, which is how a card survives a daemon restart.

## What the server cannot do

Slash commands that only OpenCode's terminal can run are refused by name before anything is sent, with the way out (switch the session to Terminal): help, new, clear, sessions, resume, continue, models, agents, themes, editor, init, connect, share, unshare, undo, redo, compact, summarize, export, thinking, details, timeline, fork, copy, rename, mcps, status, skills, variants, timestamps, exit, quit, q, tools, sidebar. The list is `TERMINAL_ONLY_COMMANDS` in `selectors.ts`. Custom commands are not yet looked up on the server.

Tools OpenCode runs for a session see the shared server's environment, not a per-session worktree environment.

## Setting

`executionTransports` in `packages/shared/contracts/agentClients.ts` lists, per agent, the transports it can run on (Claude `tmux` and `sdk`, OpenCode `tmux` and `server`). The "Sessions run in" row is built from it, on the web and on the phone, with one value per agent. Claude's stays in `users.claude_backend`, the others in `users.agent_backends`, mirrored by the heartbeat into the machine's config.

## Not yet verified

No real OpenCode was run for this. Behavior read from OpenCode 2.5.1's source: the routes, the idempotent message id, the permission shape, `--auto` being the TUI's. Assumed: `opencode serve --hostname 127.0.0.1 --port 0` announces `listening on http://...:PORT`, that sessions the server creates reach the store watcher, and the macOS launchd path. First live run: start with and without a profile, send, answer a card once/always/reject, a required card in auto, Stop in a turn, restart the daemon in a turn and with a card open, kill the server in a turn, a 1.x message, a slash command, two profiles, the last session leaving.
