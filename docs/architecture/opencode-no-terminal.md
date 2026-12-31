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

### What the server runs in

The profile's server is started with that profile's own environment (`opencodeProfileEnv`: its roots, an allowlist of the machine's, none of its login or keys). The machine's server is started with the machine's environment, which a host that restarts it supplies from its own process, so every variable that belongs to one session is taken out first (the launch token, the conversation id, the cloud flag, the resource index, the worktree's ports and identity, the stable-context choice). It also gets the machine's managed provider keys, read from the 0600 key store the terminal launch sources, because a terminal session without a profile has them and a turn on the server would otherwise fail to sign in. A profile never meets those keys. The keys are in the child's environment and nowhere else: not in an argument, a log, the record or a spec.

A key changed while a server runs does not reach it: the environment of a process is fixed when it starts. The next server picks it up, which is when the last session has left and a session starts again. To apply a change at once, end the sessions on the machine's server.

### Where the tools run

OpenCode runs the tools of every session of a profile under that one server. A terminal session gets its own worktree ports, ssh agent, conversation id, launch token and cloud flag from the line that launches its pane, so none of them can sit in the server's environment. Each session is given its own instead, through `PUT /api/session/:id/environment`, which replaces the environment its local shell commands run in. That is what OpenCode's own terminal does with its environment before a prompt (`cli-rs/crates/store/src/environment.rs`), without both password variables, and so does codecast: the server's environment, minus `OPENCODE_PASSWORD` and `OPENCODE_SERVER_PASSWORD`, plus the session's variables.

- Uploaded before every message the first time a session meets a server, and again whenever it meets a new one. The server keeps it in memory only (`core/src/session/environment.ts`), so a restarted server has none. A message is not sent when the upload failed, and that is an error the daemon retries.
- A subagent's session is a session of its own and starts without one. It gets the same environment as soon as it is known (`session.created` with a parent that is ours, or found through a permission or form listing).
- That gap cannot be closed from here, and is open for a moment. What the source says: the environment is a map from session id to variables that `get` answers `undefined` for when there is none (`core/src/session/environment.ts`), the only way to set one is `PUT /api/session/:id/environment`, which needs the id, and the server makes the subagent's session itself during the parent's turn, so the id does not exist before the session does. There is no route that sets a default for sessions without one, and nothing to hold the subagent's first command back. A shell command the subagent runs before the upload lands runs with whatever the server uses for a session with none. The code that decides that is not in the source tree available here. Assume it is the server's own environment, the server's password and (on the machine's server) the managed provider keys included, which is the same exposure as the next point and no wider. The window is the time between `session.created` reaching the host and the `PUT` answering (two local requests), and it only matters for a subagent whose very first action is a shell command.
- Not read from the source tree available here: how the shell tool reads the uploaded environment, and which other tools do. Assume that anything other than local shell commands (a local MCP server, an LSP, a formatter, a plugin) starts from the server's own environment, which holds the server's password and, on the machine's server, the managed provider keys. The password is the exposure that remains: an agent that can run such a process and read its environment can answer its own permission requests. Keeping it out of the shell commands closes the common path, not that one.

### Memory scope and stopping a host

A host is placed in a memory scope of its own. A server a host starts is a process that outlives the host and serves every session of its profile, so it is started as the "shared" kind of `memoryScope.ts`: it leaves its caller's scope and has none of its own, so one session's limit never covers the server every other session shares, and ending that host never ends it. A stuck host's last-resort stop kills its whole tree, and the server and what runs under it are taken off that list (`killList.ts`), because they belong to the other sessions.

### What the daemon adopts

After a restart the daemon (or a host) reuses a server only when it can prove it started it:

1. the record file exists and the recorded pid is alive,
2. the process start time of that pid equals the recorded one (a reused pid fails here),
3. the password it holds opens `GET /api/info` (a server that is not ours answers 401),
4. `/api/info` reports the recorded pid.

A server whose pid and start time match but whose password is lost or refused, or that does not answer as itself, is the process codecast started and cannot drive: it is stopped before a new one starts, so two never run side by side. A server where the start time does not match (a reused pid) is never signalled. A live pid whose start time cannot be read keeps its record and is left alone. A server that is ours but does not answer yet is waited for, never replaced. Whatever else holds the recorded port is never touched.

### Races on one profile's server

A host starts per session, so several can ask for the same profile's server at once, and the last one can leave while another joins. Both sides run under one lock per profile (`lockFile.ts`, which steals a lock whose holder died): "read the record, adopt or start, write my lease" and "drop my lease, any left, stop". A joiner is therefore either seen by the leaver or starts a new server after the stop.

### Leases and stopping

Each session holds a lease file (its pid and start time). When the last live lease leaves, the server stops, unless `GET /api/session/active` shows a running turn, which a stop must not end. A session leaves the server before its host is told to exit: the lock, the check for running turns and the stop take up to a few seconds, and the host exits a fraction of a second after it is told. A host that failed to start leaves too.

A run that nobody drives is not left for ever. When no live lease is left and the server still lists active sessions (a list that cannot be read counts as work of unknown kind, kept under the same two-hour bound), `orphans.ts` looks at each: one that only waits on a permission or a form (or whose subagent does) can never end, because the host that would answer is gone, so it is interrupted and the server stops. A session that really works is left to finish. The first time it is seen without a host is written down (`<key>.orphaned`), and once it has gone on for two hours (`ORPHAN_WORK_MS`) it is interrupted too and the server stops. A host that comes back (a live lease again) starts the count anew. Two hours is a guess at the longest turn nobody is reading: a person who wants the result starts the session again and finds it where the server left it.

A sweep stops servers nobody holds a lease on and drops records of servers that are gone. It runs at daemon boot and then every minute (`watchServers`), so a host that crashed or was killed, and a server kept up by a turn that has since ended, are found without anyone calling. With no server it reads one directory.

### A server that keeps dying

Every host that finds the server dead starts a new one, so one that dies at once would be started again every few seconds by all of them. Deaths are written down under the profile's lock. The first is followed by a start at once, then a start is refused for 2 s after the second death, 4 s after the third and so on up to a minute (deaths older than ten minutes are forgotten). A refused start is an error to the session, which the daemon retries, and it ends a running turn with the usual failure.

### A server that dies in a turn

Each session on it shows the failure once ("The OpenCode server stopped while this session was working. Send a message to carry on."). The next call from each host takes the profile lock and finds either the one new server the first of them started or starts it, so all of them end up on one. A host that reaches a replaced server while it believed a turn was running ends that turn as a failure, never as a success.

### OpenCode updated on disk while the server runs

An adopted server keeps the version it started with until its last session leaves. A session whose binary and server are the same major version (2) goes on. A session whose server or binary is another major version, or whose server did not say, does not run: a new start falls back to the terminal with the reason, and a session that already ran says that it cannot run until that changes. Its lease is released. Codecast's calls are never sent to a server of a dialect it has not read.

## What a look at the server may conclude

The event stream is volatile, so the session also looks: whether a turn runs, and what waits on a person.

- looks never overlap, and one that fails (a timeout, a 5xx, a 404 on a list) concludes nothing. Only a server that was replaced, or one that cannot be brought up (it did not start, or it keeps dying), ends a running turn by itself. A server whose process is alive and does not answer is slow, not over: the look says nothing and the next one asks again. Not for ever: after five minutes of only slow answers (`SLOW_MS`) it counts as lost and the turn ends with the usual failure, and any single answer starts the count again. A look waits for such a server a few seconds (`answerWaitMs`), never the start's minute, because it holds the profile's lock.
- what the stream said while a look was asking outranks what the look was told, after every question the look asks (the active list, the session's own record, the requests): a run that started meanwhile is not ended by the older answer, and a card shown meanwhile is not settled by it.
- the session's own record says how its last run ended (`outcome`) and when it last got busy and last went idle. OpenCode reads a session as running while it got busy after it last went idle (`time_busy > coalesce(time_idle, -1)`), so a session busy and never idle is running, and the active list not showing it ends nothing. Its outcome is used only once it is idle (`idle >= busy`); until then it is the run before's.
- a host that starts in the middle of a turn reports the session boundary first and "thinking" after it, so the app is never told "idle" about a session that works.
- a message the server took makes the session work, even when every event is missed, until a run starts and ends, a look finds the run over, or the server shows that no run started for it (20 s). A run began for the message when the session's busy time is later than the one read just before the message was sent, not when it is near the send time. A turn found over by a look is reported as the server says it ended (`outcome`: succeeded, failed or interrupted).
- a stop before any run began ends that wait and says the session is idle (a finished notice, no activity left saying "thinking").
- a retry of a message that is already on the server waits for a run only when the server has not run anything since the message was minted (the time is in its id: 36 bits of it, read against the present), so a turn long over is not announced a second time.

## Sending a message exactly once

Each codecast message gets one OpenCode message id (`msg_` plus the shape OpenCode mints), written to a per-session ledger before anything is sent. OpenCode's `Session.prompt` treats the same id as the same message, so a retry, a host restart and a lost answer all name one message. The first step of every send is to ask whether OpenCode already has that id (the server, then the store). Only a definite answer counts: "found" settles the send, "refused" (a 4xx) is shown and never retried, and anything else is unknown and the same id is tried again later without a guess.

The ledger file of a session is dropped only when the session really ends (`stop` with `forget`). A start that failed forgets its binding too and keeps the ledger: dropping it there would send the person's message a second time under a new id when they retry.

The terminal is a fallback only until the first message is accepted. After that a failure is shown to the person and the message is never sent to a second driver.

## Questions

OpenCode asks a person through forms (`form.created`, `GET /api/session/:id/form`, `POST .../form/:formID/reply`, `DELETE .../form/:formID?message=`). A form that can be put on the card codecast already has for a question is shown there (`AskUserQuestion`), and the answer goes back in the form's own types.

The card is a message of the conversation. Claude's card comes from the AskUserQuestion call in its transcript, and OpenCode's transcript has none, so the daemon writes the one message such a call would have been (`opencodeServe/formCard.ts`, as it does for a menu it scrapes off a terminal): an assistant message with the call, its id the form's id, and when the form is settled (answered, cancelled, gone, the session ended) a message with the call's result. The result is Claude's own text for an answer (`User has answered your questions: "Q"="A", ... You can now continue with the user's answers in mind.`, the picks or the typed words per question), which the web and the phone read back as the card's answers, and for a form nobody waits for "The question is closed: ...", which the daemon counts as no answer (`convex/lib/askAnswer.ts`). A card that could not be written is tried again by itself, with a pause that grows to a minute, while its form stands. Which cards stand open is on disk (`form-cards.json` in the server directory): a restarted daemon finds the form again in its host's list and writes no second card, a card whose form was settled while no daemon was reading is closed when the host's list is read, and a closed one is never opened again. A host that dies leaves its cards open, as a Claude question stays open when its host dies: the form is the server's, the next host lists it again, and only the form's end or the session's closes the card. A stopped session's open card is not "waiting for you" in the inbox (it is idle), and a parked one keeps its question, as for Claude. The heartbeat's checks of a terminal pane never touch these sessions: `heartbeatHealthCheck` returns at once for a session with no tmux name, and only a pane's name is ever cached. An answer names the card (`tool_use_id`, the form's id), and one for a form that is gone is told to the person and not sent, as for Claude (`lateAnswer.ts`).

A message typed in chat while a form is open: for a form that is one free-text field, or one question with a `custom` field, the words are the answer and are not sent again as a message. Words typed on a card of several questions ("Header: answer" per question) go to each question that has a `custom` field. Only a form with no place for the words is cancelled, the card says they were passed on, and the message is sent after it, as for Claude. A message a machine sent is held until the question is closed.

The form's shape is read from OpenCode's own ACP client (`cli-rs/crates/acp`: its tests and `src/elicitation.rs`): title "Questions", `metadata.kind` "question", one field per question (`q0`, `q1`), whose `title` is the short header and `description` the question, a `string` with options or a `multiselect`, `custom: true` when words are an answer too (a string's words replace the pick, a multiselect's join its picks). That client shows only the kinds "question" and "websearch.provider" and never a field that looks like it collects a secret, and so does codecast: any other kind (an MCP sign-in, a setup step) is cancelled with the reason, a text field worded like a password, a credential or a credential's token (whole words: "Which tokenizer?" and "How many tokens" are questions) is cancelled, and a choice worded like one is asked without its typed answer.

- each field is one question. A string with options, and a boolean (Yes or No), are questions to pick one from. A multiselect is a question to pick several from. A string, number or integer without options is a question answered in words, which the card takes as the whole answer to a form that has that one question. A field marked `custom` takes words too.
- a hidden field with a default is answered with its default and not shown.
- a form with a field that cannot be shown honestly is cancelled with a message that says why, and the session shows the person the same: an external step (a browser sign-in), a field that depends on earlier answers (`when`), a hidden field with no default, a list with no options, two options with one label, an option label that holds a comma, a kind of field codecast does not know, or words mixed with picks (the card has one place for words, which belongs to the whole form).
- a dismissed card, words that are no answer, a required question left empty, a pick that is not an option, or an answer the server does not accept cancels the form with the person's words or the server's, so its asker is told.
- auto mode never answers a question.
- forms are reconciled like permission requests, because their events are ephemeral: the session's list, and the directory's list for a subagent's.
- a form whose owner is `global` (MCP's elicitations, which are not attributed to a session) is not shown and not touched. Its asker waits, and nobody is told: codecast cannot tie it to a session.
- not read: the question tool's own code (it is not in the source tree). Its form is read from the ACP client's tests, which are what the tool produces as far as that client goes.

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

Slash commands that do not work in a session without a terminal yet are refused by name before anything is sent, and the person is told so, and that a new session started in Terminal has them: help, new, clear, sessions, resume, continue, models, agents, themes, editor, init, connect, share, unshare, undo, redo, compact, summarize, export, thinking, details, timeline, fork, copy, rename, mcps, status, skills, variants, timestamps, exit, quit, q, tools, sidebar. The list is `TERMINAL_ONLY_COMMANDS` in `selectors.ts`. Most of them open the terminal UI's own dialogs. A few, compact among them, have a server route that this client does not use yet.

A command of the person's own is found from `GET /api/command?location[directory]=` and refused the same way. Its run route takes no message id, so a lost answer could run it twice, and codecast does not send it. A list that cannot be had never blocks a message.

A message that was not sent is not a refusal: a session that has stopped, a server that is not there and an environment that could not be set are plain errors, which the daemon retries. Only the server's own no, and a command that does not work here, are refusals.

A start that names an agent definition (a prompt and tool rules) runs in the terminal and says why, because the server applies none of it.

## Setting

`executionTransports` in `packages/shared/contracts/agentClients.ts` lists, per agent, the transports it can run on (Claude `tmux` and `sdk`, OpenCode `tmux` and `server`). The "Sessions run in" row is built from it, on the web and on the phone, with one value per agent. Claude's stays in `users.claude_backend`, the others in `users.agent_backends`, mirrored by the heartbeat into the machine's config.

## Not yet verified

A permission mode kept over a host restart is lost, as it is for direct Claude sessions: a restarted host starts from the launch arguments.

No real OpenCode was run for this. Behavior read from OpenCode 2.5.1's source: the routes, the idempotent message id, the permission shape, `--auto` being the TUI's. Assumed: `opencode serve --hostname 127.0.0.1 --port 0` announces `listening on http://...:PORT`, that sessions the server creates reach the store watcher, and the macOS launchd path. Also assumed: that a subagent's first shell command can run before its environment lands (above), and that a server that is alive and silent for up to five minutes recovers. First live run: start with and without a profile, send, a question with options, one with several choices, one with free text and one with a field it cannot show, a saved provider key reaching a turn on the machine's server (and not on a profile's), `echo $CODECAST_CONVERSATION_ID` and a worktree's `$PORT_WEB` in the agent's shell, `env | grep OPENCODE_` in it (nothing), a subagent's shell, the last session leaving (the server gone within seconds of the host), a host killed (the server gone within a minute), answer a card once/always/reject, a required card in auto, Stop in a turn, restart the daemon in a turn and with a card open, kill the server in a turn, a 1.x message, a slash command, two profiles, the last session leaving.
