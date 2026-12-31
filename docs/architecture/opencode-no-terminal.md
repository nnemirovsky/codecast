# OpenCode without a terminal

A person can pick "No terminal" for OpenCode in Settings, Agents ("Sessions run in"). The session is then created, prompted, answered and stopped through an `opencode serve` this machine runs, and no tmux pane exists. It is off by default and works with OpenCode 2.x only. OpenCode 1.x keeps running in the terminal and the person is told why.

OpenCode's own database stays the transcript source. The server gives state, permission requests and control, never message bodies.

## Shape

An OpenCode session is a third kind of session in the direct host of [claude-sdk-backend.md](claude-sdk-backend.md): one `cast _claude-sdk-host` process per session, the same socket protocol, and the daemon's `ClaudeSdkBackend`. Every daemon call site that asks `claudeSdkBackend.owns(conversation)` treats it the same way, which is why `daemon.ts` grew by no lines. Everything specific to OpenCode lives in `packages/cli/src/opencodeServe/` and is loaded by dynamic import. The backend reaches it only through `claudeSdk/opencodeParts.ts`.

| File | What it holds |
|---|---|
| `serverRecord.ts`, `serverProcess.ts` | the per-profile server: start, proof, leases, stop, boot sweep |
| `api.ts` | the 2.x routes codecast uses |
| `session.ts` | the session inside the host: sends, permissions, forms, status, Stop |
| `forms.ts`, `formCard.ts` | what a form becomes on the question card, and the card itself |
| `ledger.ts` | the message id minted once per codecast message |
| `orphans.ts`, `killList.ts` | runs nobody drives, and what a stuck host's kill spares |
| `selectors.ts`, `start.ts` | 2.x gate, launch argv, permission mapping, commands the server cannot run, the start path and its fallback |
| `testing/` | a fake `opencode` binary and a fake 2.x server, used by every test |

## One server per provider profile

A profile's server runs in that profile's environment (`opencodeProfileEnv`) and nothing of another profile's or of the machine's login. The machine without a profile has its own server. Servers are separate detached processes (a launchd job on macOS, a detached spawn elsewhere), never children of the daemon, so a daemon restart does not touch them. The server listens on 127.0.0.1 only. Its password is made by codecast, kept in a 0600 file in a 0700 directory, handed to the child through its environment, and never on an argv, in a log or in the record.

The machine's server is started with the machine's environment minus every variable that belongs to one session (launch token, conversation id, cloud flag, worktree ports and identity), plus the machine's managed provider keys from the 0600 key store the terminal launch sources. A profile never meets those keys. A key changed while a server runs reaches the next server, once the last session has left.

### Where the tools run

OpenCode runs the tools of every session of a profile under that one server, so a session's own variables (worktree ports, ssh agent, conversation id, launch token) cannot sit in the server's environment. Each session is given its own through `PUT /api/session/:id/environment` (the server's environment minus its password variables, plus the session's), as OpenCode's own terminal does. It is uploaded before a message the first time a session meets a server and again for a new one, because the server keeps it in memory only. A message is not sent when the upload failed, and the daemon retries. A subagent's session starts without one and gets it as soon as it is known.

### Memory scope and stopping a host

A server a host starts outlives the host and serves every session of its profile, so it is started as the "shared" kind of `memoryScope.ts`, leaving its caller's scope. A stuck host's last-resort stop kills its tree, except the servers named by the records and what runs under them (`killList.ts`). The list of records skips every name that is not a server's key, one name at a time.

### What the daemon adopts

After a restart the daemon or a host reuses a server only when it proves it started it: the record's pid is alive, its process start time equals the recorded one (a reused pid fails here), its password opens `GET /api/info`, and `/api/info` reports the recorded pid. A server whose pid and start time match but whose password is lost or refused is stopped before a new one starts, so two never run side by side. A reused pid is never signalled. A live pid whose start time cannot be read keeps its record. A server that is ours but does not answer yet is waited for, never replaced. Whatever else holds the recorded port is never touched.

### Races, leases and stopping

Several hosts can ask for one profile's server at once while the last one leaves. Both sides run under one lock per profile (`lockFile.ts`, which steals a lock whose holder died): "read the record, adopt or start, write my lease" and "drop my lease, any left, stop". A joiner is either seen by the leaver or starts a new server after the stop.

Each session holds a lease file (pid and start time). When the last live lease leaves, the server stops. A session leaves before its host is told to exit, and a host that failed to start leaves too.

A run nobody drives is not left for ever (`orphans.ts`). When no lease is left and the server lists active sessions, one that only waits on a permission or a form (or whose subagent does) can never end, so it is interrupted. One that works is written down (`<key>.orphaned`) and left for two hours (`ORPHAN_WORK_MS`), then interrupted. A host that comes back starts the count again. A server alive and ours but too busy to answer, or a list of active sessions that cannot be read, is work of unknown kind and waits under the same bound.

A sweep at daemon boot and then every minute stops servers nobody holds a lease on and drops records of servers that are gone. A host that crashed, or a server held up by a turn that has since ended, is found without anyone calling.

### A server that keeps dying

Deaths are written down under the profile's lock. The first is followed by a start at once, then a start is refused for 2 s after the second death, 4 s after the third and so on up to a minute (deaths older than ten minutes are forgotten). A refused start is an error to the session, which the daemon retries.

### A server that dies in a turn

Each session on it shows the failure once ("The OpenCode server stopped while this session was working. Send a message to carry on."). The next call from each host takes the profile lock and finds the one new server the first of them started. A host that reaches a replaced server while it believed a turn was running ends that turn as a failure, never as a success.

### OpenCode updated on disk while the server runs

An adopted server keeps its version until its last session leaves. A session whose binary and server are both major version 2 goes on. Any other combination, or a server that did not say, does not run: a new start falls back to the terminal with the reason, and a session that already ran says it cannot run until that changes. Codecast's calls are never sent to a server of a dialect it has not read.

## What a look at the server may conclude

The event stream is volatile, so the session also looks: whether a turn runs, and what waits on a person.

- Looks never overlap, and one that fails concludes nothing. Only a server that was replaced, or one that cannot be brought up, ends a running turn by itself.
- A server that is alive and does not answer is slow, not over. The look says nothing and asks again. After five minutes of only slow answers (`SLOW_MS`) it counts as lost, and any answer of the server, a successful proof included, starts the count again. A look waits for such a server 5 s (`answerWaitMs`), never the start's minute, because it holds the profile's lock.
- What the stream said while a look was asking outranks what the look was told.
- A session runs while it got busy after it last went idle (`time_busy > coalesce(time_idle, -1)`), so one busy and never idle is running, whatever the active list says. Its `outcome` is used only once it is idle.
- A message the server took makes the session work until a run starts and ends, a look finds the run over, or none started for it (20 s). A run began for the message when the session's busy time is later than the one read just before the send. If that read failed there is no baseline, and a run counts as the message's when its busy or idle time is at or after the moment just before the post (taken before it, so a run that ended before the post returned is found).
- A host that starts in the middle of a turn reports the session boundary first and "thinking" after it. A stop before any run ends the wait and says the session is idle.
- A retry of a message already on the server waits for a run only when none began since it was minted. The time is in its id (36 bits of it, read against the present).

## Sending a message exactly once

Each codecast message gets one OpenCode message id, written to a per-session ledger before anything is sent. OpenCode's `Session.prompt` treats the same id as the same message, so a retry, a host restart and a lost answer all name one. The first step of every send asks whether OpenCode already has the id (the server, then the store). Only a definite answer counts: "found" settles the send, "refused" (a 4xx) is shown and never retried, and anything else is unknown and the same id is tried again later.

The ledger is dropped only when the session really ends. A start that failed forgets its binding but keeps the ledger, or the person's retry would send the message again under a new id. The terminal is a fallback only until the first message is accepted.

## Questions

OpenCode asks a person through forms (`form.created`, `GET /api/session/:id/form`, `POST .../form/:formID/reply`, `DELETE .../form/:formID?message=`). A form that fits the question card is shown there (`AskUserQuestion`), and the answer goes back in the form's own types.

The card is a message of the conversation. OpenCode's transcript has no AskUserQuestion call, so the daemon writes the message such a call would have been (`formCard.ts`): an assistant message with the call, keyed by the form's id, and when the form is settled a message with its result. Which cards stand open is on disk (`cards/forms.json`).

- **Result text.** An answer closes the card with Claude's own text (`User has answered your questions: "Q"="A", ...`), which the web and the phone read back as the answers. A form nobody waits for closes with "The question is closed: ...", and words no question could take close with Claude's own words for that, which the daemon counts as no answer (`convex/lib/askAnswer.ts`).
- **A host that dies leaves its cards open**, as a Claude question stays open. The form is the server's, and the next host lists it again. A stopped session is idle, so an open card there is not "waiting for you" in the inbox, and a parked session keeps its question. Only the form's end, or the session's, closes a card.
- **A list that was never read closes nothing.** A host says in its state whether it read its lists from the server (`listed`), and the daemon closes cards the list does not hold only for a host that did.
- **A form the host lists is never invisible.** If its card was closed, a fresh card is written under a call id of its own, and an answer naming it answers the form.
- **An answer counts as given only once the server took it.** If it did not arrive, the list is asked. A form gone from it was taken, and its card closes with the picks. A form still on it did not get the answer: the card closes with "The question is closed: your answer was lost" (no answer, never the picks), the person is told, and the form gets a fresh card under new ids, dated now, which can be answered. Nothing is marked settled for it. When the server cannot be asked, nothing is claimed: the person is told it could not be checked, and the next list read decides (a fresh card if the form stands, taken if it is gone). An answer the server does not accept is cancelled with the reason, and if that fails too the card closes with "answer not accepted" and the form gets a fresh card. A form gone before the answer got there is closed as nobody waiting and the person is told.
- **Who settled a prompt** is decided in one place (`settled` in `session.ts`). A prompt counts as answered by the person only when an answer of theirs is on its way and the server's event is the one that answer causes (a reply makes `permission.replied` or `form.replied`, a cancel carrying their words makes `form.cancelled`), or the prompt is only found gone after a reply that was lost. Everything else is an abort: Stop, a cancel at the server, a permission answered elsewhere or withdrawn, the end of the session. An abort closes the card without the picks.
- A card that could not be written is tried again by itself with a pause growing to a minute.

A message typed in chat while a form is open: for one free-text field, or one question with a `custom` field, the words are the answer. On a card of several questions, words laid out as "Header: answer" go to each question that takes words. Only words with no place to go cancel the form, and the card says so. A message a machine sent is held until the question is closed.

The form's shape is read from OpenCode's own ACP client (`cli-rs/crates/acp`): title "Questions", `metadata.kind` "question", one field per question (`q0`, `q1`), `title` the short header, `description` the question, a `string` with options or a `multiselect`, `custom: true` when words are an answer too. Like that client, codecast shows only the kinds "question" and "websearch.provider" and never a field that collects a secret. Secrets are matched by whole words built from word lists in `forms.ts` ("Which tokenizer?" and "How many tokens" are questions, "Paste your token" is not).

- A string with options, and a boolean, are questions to pick one from. A multiselect picks several. A string, number or integer without options is answered in words.
- A hidden field with a default is answered with it and not shown.
- A form that cannot be shown honestly is cancelled with a message that says why, and the person sees the same: an external step, a field that depends on earlier answers, a hidden field with no default, an empty list, two options with one label, an option label with a comma, an unknown kind of field, or words mixed with picks.
- A dismissed card, words that are no answer, a required question left empty, a pick that is not an option, or an answer the server rejects cancels the form with the person's words or the server's, so its asker is told.
- Auto mode never answers a question. Forms are reconciled like permission requests, from the session's list and the directory's for a subagent's.
- A form owned by `global` (MCP's elicitations) is not shown and not touched. Its asker waits and nobody is told.

The heartbeat's checks of a terminal pane never touch these sessions. `heartbeatHealthCheck` returns at once for a session with no tmux name, and only a pane's name is ever cached.

## Permissions

In 2.x `--auto` is the client's doing: the TUI answers `once` to every request whose metadata is not `required: true`. Codecast's terminal launch always adds `--auto` and the pane's mode cannot be changed from the app.

| Terminal | Server session |
|---|---|
| launch with `--auto` (always) | the host answers `once` to each request not marked required, a required one opens the usual card |
| mode "default" in the app | every request opens a card |
| mode "bypassPermissions" in the app | as `--auto` |
| any other mode | refused with the reason, as the terminal cannot reach one either |

A card is answered once. A second or late answer finds nothing pending and is dropped. `permission.asked` is ephemeral, so the host also lists pending requests when it starts and every four seconds, which is how a card survives a daemon restart.

## What the server cannot do

Slash commands that do not work without a terminal are refused by name before anything is sent, and the person is told so, and that a new session started in Terminal has them. The list is `TERMINAL_ONLY_COMMANDS` in `selectors.ts`. A command of the person's own is found from `GET /api/command` and refused the same way, because its run route takes no message id and a lost answer could run it twice. A list that cannot be had never blocks a message.

A message that was not sent is not a refusal: a stopped session, a missing server and an environment that could not be set are plain errors, which the daemon retries. Only the server's own no, and a command that does not work here, are refusals. A start that names an agent definition runs in the terminal and says why, because the server applies none of it. So does a session without memory (`docs/architecture/no-memory.md`): the start block comes from a plugin inside the server that all sessions share, which cannot see one session's flag. A session on the server that gets the flag later, from a parent it is linked to, has it in its shell from the next start of its host, and its start block stays as it was.

## Setting

`executionTransports` in `packages/shared/contracts/agentClients.ts` lists, per agent, the transports it can run on (Claude `tmux` and `sdk`, OpenCode `tmux` and `server`). The "Sessions run in" row is built from it, on the web and on the phone. Claude's stays in `users.claude_backend`, the others in `users.agent_backends`, mirrored by the heartbeat into the machine's config.

## Not yet verified

No real OpenCode was run for this. Read from OpenCode 2.5.1's source: the routes, the idempotent message id, the permission shape, `--auto` being the TUI's, and the busy and idle rule. Everything else below is assumed.

- `opencode serve --hostname 127.0.0.1 --port 0` announces `listening on http://...:PORT`, and sessions the server creates reach the store watcher. The macOS launchd path.
- A server that is alive and silent for up to five minutes recovers.
- A subagent's first shell command can run before its environment lands (the server has no route to set a default, and its code for a session with none is not in the source available). Anything other than local shell commands (a local MCP server, an LSP, a plugin) starts from the server's own environment, which holds its password and, on the machine's server, the managed keys. An agent that can read it can answer its own permission requests.
- The question tool's own code. Its form is read from the ACP client's tests.
- A permission mode kept over a host restart is lost, as for direct Claude sessions.
- First live run: start with and without a profile, send, a question with options, several choices, free text and a field it cannot show, a saved key reaching a turn on the machine's server and not on a profile's, `$CODECAST_CONVERSATION_ID` and `$PORT_WEB` in the agent's shell, `env | grep OPENCODE_` in it (nothing), a subagent's shell, the last session leaving, a host killed, a card answered once, always and rejected, a required card in auto, Stop in a turn, a daemon restart in a turn and with a card open, a killed server in a turn, a 1.x message, a slash command, two profiles.
