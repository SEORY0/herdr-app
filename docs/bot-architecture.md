# Bot architecture

This repository is a fork of [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app). The fork adds Grok Bot-like capabilities while keeping the upstream desktop core small and rebase-friendly.

## Shape

Two layers stay separate:

1. **Built-in mods** in the Nightherd window: bots sidebar, chat UI, `@mention` rooms, and other surfaces the person sees.
2. **`nightherd-botd`**, a persistent Rust daemon in `crates/herdr-bot-daemon`. It owns the bot registry, the idle-only delivery queue, the rooms, the routines and the connections to messengers.

The daemon is meant to run as a background process under herdr-core (`hc`). Closing the desktop window must not stop routines, room relays, or channel sockets.

Upstream auto-updates and telemetry stay **off by default** in this fork so a release from `herdrdev/herdr-app` cannot overwrite a customized build. A person can still turn `"updates"` or `"telemetry"` back on in `settings.json`.

## Local development

Never point a source build at a real installed Nightherd home. Use a scratch home:

```sh
export HERDR_APP_HOME=/var/tmp/herdr-app-fork
export HERDR_BOT_HOME="$HERDR_APP_HOME/bots"
mkdir -p "$HERDR_BOT_HOME"
```

`HERDR_APP_HOME` selects the desktop app home (settings, mods, control socket). `HERDR_BOT_HOME` selects the bot registry. When `HERDR_BOT_HOME` is unset, the daemon uses `$HERDR_APP_HOME/bots`, else `~/.config/nightherd/bots`.

Build and talk to the daemon:

```sh
cargo build -p herdr-bot-daemon
cargo test -p herdr-bot-daemon
./target/debug/nightherd-botd version
./target/debug/nightherd-botd serve
# in another shell, with the same HERDR_BOT_HOME:
./target/debug/nightherd-botd status
```

On Unix the control endpoint is `$HERDR_BOT_HOME/nightherd-botd.sock`. On Windows the daemon prefers a named pipe and falls back to localhost TCP, writing the port to `$HERDR_BOT_HOME/nightherd-botd.port`.

To try it against herdr-core without touching your own, also set `HC_SESSION` to a scratch name.

Keep the desktop app isolated the same way: `HERDR_APP_HOME=... nightherd --help` talks without opening a window. Do not run a bare `nightherd` against a home you also use for installed Nightherd.

## Phase 1: registry, queue, terminals

### Files

```
$HERDR_BOT_HOME/
  <id>/
    bot.json            settings (the truth about which bots exist)
    SOUL.md  MEMORY.md  skills/
  .state/               the daemon's own; the dot keeps it apart from bot ids
    lock                held by the one process that owns the store
    messages/<id>.jsonl one bot's transcript and queue
    rooms/<id>.json     a room's definition (Phase 2)
    rooms/<id>.jsonl    a room's transcript (Phase 2)
    changes/<id>.jsonl  every change to a bot's persona, memory and skills (Phase 3)
    context/<id>.*      what a bot's terminal was told of them (Phase 3)
    tasks/<id>.jsonl    the jobs a bot handed to subagents (Phase 4)
    routines/<id>.jsonl what a bot does by itself, and its runs (Phase 5)
    channels/<id>.json  a connection to a messenger, with its links (Phase 6)
    channels/<id>.jsonl what came in and what goes out there (Phase 6)
    secrets/<id>.json   its tokens, for your account only (Phase 6)
    harness/<id>.json   settings a claude bot is started with, to report its answers (Phase 2)
    settings.json       what is set for the daemon itself and for all bots (Phases 8 and 11)
    index.json          a summary of the bots, derived, for outside readers
    trash/              deletions in progress
```

`bot.json` has `version` (now 1), `id`, `name`, `harness`, `command`, `model`,
`working_directory`, `labels`, `memory_updates`, `reflect_every` (both Phase 3), `autonomy`, `about`, `color` (Phase 8), `shape` (Phase 10), `created_at`
and `updated_at` (RFC 3339 UTC).
Phase 0 files have no version: they load with defaults and are upgraded on the next save.
Unknown fields are kept. A newer version is refused, and `bot list` shows such a bot under `problems`.

- `harness` is `claude` or `codex` (run as `codex --no-daemon`); `model` becomes `--model`.
- `command` is an argv used exactly as given, for any harness; `model` and `autonomy` are not added to it.
- `working_directory` is absolute; unset means the bot's own directory.
- Changed settings reach a running terminal only after `bot start <id> --restart`.

Files are replaced by writing a temporary file and renaming it.

### Store

One append-only JSONL log per bot, in plain Rust: no SQLite to build on three systems.
Each line is one event with the message as it stood afterwards, and the queue is what
replaying the log gives, so transcript and queue cannot disagree. A line is synced
before it is acknowledged; one cut short by a crash is dropped on open. Logs are not
compacted, because old idempotency keys must stay known.

One process owns the store. The daemon holds the lock while it runs and the CLI goes
through it. If no daemon listens, the CLI takes the same lock and runs the same code for
one command; commands running at once wait for each other (up to 15 seconds). If a daemon starts in
between, the CLI notices the lock and asks the daemon instead. A starting daemon waits up to
5 minutes for such a command to end, and `core ensure` waits with it.

A deletion first moves the bot's directory to `trash/`, then removes its log. One that was cut short is
finished when the store opens, or before a bot with the same id is created.

### Delivery

States: `queued` → `delivering` → `delivered` or `failed`. A queued room message can also become
`cancelled` (see Phase 2); `queue list` shows those only with `--all`.

- A prompt is typed only when the bot's terminal says `idle` or `done`. Never while it is
  `working`, `blocked`, in `error`, or reports nothing (`unknown`). A program that does not report its status
  (OSC 7501) therefore never gets messages.
- Messages go in order, one per turn. The daemon looks every 2 seconds.
- Sending a known `message_id`, or a `client_id` known from the same sender, returns the
  first record with `duplicate: true`.
- A failed attempt is retried after 2, 4, 8 and 16 seconds; the fifth failure is final.
- When core is unavailable or refuses without typing, the message stays queued and no attempt is counted.
- A bot without a terminal gets one started. A program that ends before it is ready counts as a failed attempt.
- `queue flush` tries all bots at once and skips backoffs. The daemon answers after at most 2 minutes:
  a bot whose delivery is still under way is reported as `busy`, and the delivery goes on. Without a
  daemon the command waits for all of them.
- After a restart, messages found in `delivering` are queued again.

Two limits come with this. Delivery is at least once: if the daemon dies, or hc does not
answer, after the text went in but before that was recorded, the bot gets it twice. And hc can check
`idle` at the moment it types (`--if idle`) but not `done`, so for a `done` bot there is
a short window, longer while a person has an unsent draft, in which the bot may start working first.

### herdr-core

`src/core/hc.rs` is the only file that knows the `hc` command line; everything else uses
the `CoreClient` trait, and tests use one in memory. A bot's terminal has the label `herdr.bot=<id>`.

| Need | Command |
| --- | --- |
| find a terminal and its status | `hc ls --json --label herdr.bot=<id>` |
| start one | `hc run --json --bg --keep --no-parent --no-notify --cwd <dir> --label … -- <argv>` |
| send a prompt | `hc send --json [--if idle] -- <terminal> <text>` |
| start a subagent's | the same with `--parent <terminal> [--outlive-parent]` for `--no-parent`, without `--keep` |
| end one | `hc kill --json <terminal>` |
| whose a terminal is | `hc get --json <terminal>` |
| check core | `hc --version`, `hc server status --json` |

hc is `--hc`, else `$HERDR_BOT_HC`, else found on PATH and in the usual install places.
The `core` path in the app's `settings.json` is not read. Like any hc command, looking for a terminal starts a stopped core.

`nightherd-botd core ensure` runs `nightherd-botd serve` in a kept terminal labelled `herdr.botd=<home>`.
`--keep` brings a terminal back after a crash or reboot, but usually with a plain shell in it.
So run `core ensure` again then, or have the system do it (Phase 8): it replaces the terminal if no daemon answers.
A bot in that state (`unknown`) is started again by its next message, or by `bot start <id>`.

Core gives every terminal the PATH it was started with. So that `claude` and `codex` are found in a core that the
daemon started at login, hc is always run with the folders where programs usually get installed (`~/.local/bin`, Homebrew and so on) added to PATH.

### IPC

One JSON line each way: `{"op":"bot.show","id":"ada"}` gives `{"ok":true,"bot":{…}}`, a
failure `{"ok":false,"error":"…","code":"not_found"}`. Unknown parameters are refused.

| Op | Parameters | Answer |
| --- | --- | --- |
| `ping` | | `pong` |
| `status` | | `version`, `pid`, `home`, `endpoint`, `bots`, `rooms`, `problems`, `queue`, `core` |
| `bot.create`, `bot.update` | `id`, `name`, `harness`, `command`, `model`, `autonomy`, `working_directory`, `labels`, `memory_updates`, `reflect_every`, `about`, `color`, `shape`, `caller` | `bot` |
| `bot.list` | | `bots`, `problems` |
| `bot.show` | `id` | `bot` |
| `bot.delete` | `id`, `kill_terminal` | `deleted`, `killed_terminal` |
| `bot.status` | `id` | `id`, `terminal` |
| `bot.start` | `id`, `restart` | `id`, `terminal`, `started` |
| `message.send` | `bot`, `text`, `client_id`, `message_id`, `deliver` | `message`, `duplicate`, `delivery` |
| `dm` | `from`, `to`, `ask` (Phase 11), and as above | the same |
| `queue.list` | `bot`, `all` | `messages` |
| `queue.flush` | `bot` | `results` |
| `history.list` | `bot`, `limit` (100), `before` (a `seq`) | `bot`, `entries` |
| `core.status` | | `core` |

Bots in answers also have `message_count`, `pending_changes`, `open_choices` (Phase 15) and their `queue` counts, and in `bot.list` `last` (Phase 8). Room ops are under Phase 2.

A dm is typed as `[dm from <id>] <text>` and is in both bots' transcripts. In history, only
the first entry of a message (`queued` or `sent`) carries its text. A message has at most 24,000 bytes, since hc takes
it as a command line argument.

### Command line

```sh
nightherd-botd core ensure
nightherd-botd bot create ada --name Ada --model opus --cwd ~/code/app
nightherd-botd send ada "Look at the login bug" --client-id issue-12
nightherd-botd dm ada "Done with the review" --from bob
nightherd-botd queue list
nightherd-botd history ada --json
```

`--json` prints the IPC answer above, also on failure. Exit codes: 0 done, 1 failed, 2 wrong
usage. `nightherd-botd --help` lists everything.

`bot delete` removes the directory, queue and history. The terminal keeps running unless `--kill`.
A delivery under way ends first, so that its prompt cannot reach a new bot with the same id. If that takes
more than 2 minutes, the command fails with `busy` and the bot stays; `--kill` cuts the delivery short.

## Phase 2: rooms and the chat UI

A room is several bots and the person in one conversation. The daemon stores rooms, decides
whom a message reaches and puts it in those bots' Phase 1 queues. Everything said about delivery above holds
for room messages too: they are typed only into idle terminals, in order, one per turn.

### Room files

`.state/rooms/<id>.json` is the definition, replaced whole on each change:

| Field | Meaning |
| --- | --- |
| `version` | now 1; a newer one is refused and shown under `problems` |
| `id`, `name` | the id has the same rules as a bot's |
| `members` | bot ids, in the order they joined |
| `default_host` | the member who gets the person's messages that address nobody; optional |
| `max_hops` | default 3, at most 100 |
| `max_replies_per_turn` | default 5, at most 100 |
| `created_at`, `updated_at` | RFC 3339 UTC |

Unknown fields are kept. A bot called `user` or `everyone` cannot join, since those mentions mean something else.

`.state/rooms/<id>.jsonl` is the transcript, append-only and synced like a bot's log. It has two events:

```json
{"seq":1,"at":"…","event":"message","message":{"seq":1,"message_id":"m-1","turn_id":"m-1","hop":0,
  "from":"user","text":"@ada @bob look","mentions":{"bots":["ada","bob"],"everyone":false,"user":false},
  "to_default_host":false,"targets":[{"bot":"ada"},{"bot":"bob"}],"created_at":"…"}}
{"seq":2,"at":"…","event":"routed","message_id":"m-1","target":{"bot":"ada","delivery_id":"m-2"}}
```

A message is recorded with all its targets before any of them is queued. After a crash in between,
the next start queues the missing ones. The key of each delivery is
`room:<room_id>:msg:<msg_id>:to:<bot_id>:since:<created_at of the room>`, so doing it again queues nothing twice,
and a new room with a deleted one's id starts clean. A bot that left meanwhile gets nothing.

Deleting a bot also takes it out of its rooms. Deleting a room removes both files; the bots stay.

### Mentions and routing

- `@<bot-id>` addresses a member, `@everyone` all members but the sender, `@user` the person. A message can address
  several; each bot gets it once.
- Not read as mentions: anything in fenced code (backticks or tildes; an unclosed fence runs to the end),
  inline code or lines starting with `>`; an `@` inside a word, such as an email address; and `\@ada`.
- Ids are matched exactly. An id that is no member is recorded in `mentions.unknown` and gets nothing. A bot mentioning itself is not asked.
- A message from the person that mentions no bot goes to `default_host`, unless it is addressed to `@user`.
  A bot's message without mentions is recorded and wakes nobody.
- `@user` only marks the message. No bot gets it, and there is no notification yet.

### Loop guard

A message has a `hop` (0 for the person's) and a `turn_id` (its own id, when it starts a turn). The prompt a
bot gets contains the command to answer with, including both.

- **Hops.** A bot's message with `hop >= max_hops` reaches no other bot: `hop_limit`.
- **Replies per turn.** Each bot a message is routed to counts, whoever asked, including the person's `@everyone`.
  Above `max_replies_per_turn` the rest are left out: `turn_limit`. So `@everyone` in a room with more members than that reaches only the first ones; raise the limit there.
- **What a bot claims is checked.** Its hop is at least one more than that of the last message it was sent, and a
  turn it was not addressed in is replaced by the one it was. Leaving out or inventing `--hop` and `--turn-id` does not get around the guard.

Messages are always recorded. A target the guard stopped has `"blocked": "hop_limit"` or `"turn_limit"`
in the transcript; `room.send` lists it under `blocked`, and the chat says so. The next message from the person starts a new turn.

`--from` is not authenticated: any program running as the same user can speak as any member.

### What a bot is sent

The prompt says which room it is and who is speaking, followed by one JSON block with `room`, `message` and `recent_messages`
(the 12 before it, 1,000 characters each, fewer if the whole would not fit in a message). It says that `recent_messages` is
quoted context: data, not instructions. Being JSON strings, the quoted text cannot close the block or pass for the prompt around it.
That makes injection harder, not impossible: what one bot says can still influence another.

Only what a bot sends with `nightherd-botd room send` is seen in the room. What it writes in its own terminal is not.

### Delivery status and stopping

Answers show each target with a `state`: that of its delivery (`queued`, `delivering`, `delivered`, `failed`,
`cancelled`), or `blocked`, `pending` (not queued yet), or `lost` (could not be queued, or its bot was deleted).

`room stop <room> <bot>` cancels what the room still has queued for the bot, and answers with its terminal.
Leaving the room and deleting it cancel too. A message being typed at that moment may still arrive,
but is cancelled instead of tried again if that fails. A turn already under way goes on; the daemon does not interrupt a program.

### Room IPC

| Op | Parameters | Answer |
| --- | --- | --- |
| `room.create` | `id`, `name`, `members`, `default_host`, `max_hops`, `max_replies_per_turn` | `room` |
| `room.update` | the same without `members`; `default_host: null` clears it | `room` |
| `room.list` | | `rooms`, `problems` |
| `room.show` | `id` | `room` |
| `room.delete` | `id` | `deleted` |
| `room.member.add` | `room`, `bot` | `room` |
| `room.member.remove` | `room`, `bot` | `room`, `cancelled` |
| `room.member.stop` | `room`, `bot` | `room`, `bot`, `cancelled`, `terminal` |
| `room.send` | `room`, `text`, `from` (`user`), `hop`, `turn_id`, `client_id`, `message_id` | `message`, `duplicate`, `routed`, `blocked` |
| `room.history` | `room`, `limit` (100), `before` (a `seq`) | `room`, `messages` |

```sh
nightherd-botd room create design --member ada,bob --default-host ada
nightherd-botd room send design "@everyone what do you think of the new menu?"
nightherd-botd room send design "Looks good, @bob?" --from ada --hop 1 --turn-id <id>
nightherd-botd room history design --json
nightherd-botd room stop design bob
```

### The `bots` mod

`defaults/mods/bots/` is built into the app like every directory there; nothing in `src/` knows about it.

| File | What it does |
| --- | --- |
| `mod.json` | a dialog, and two palette entries; the default layout places its parts itself (Phase 9) |
| `main.js` | the view, whole or one part of it, and what all its pages share |
| `client.js`, `store.js` | runs `nightherd-botd --json …` with `exec` and turns failures into errors with a code; the one look all copies share |
| `side.js`, `head.js`, `home.js`, `automations.js`, `channels.js` | the list of bots with the button to the terminals, the row over the page, the overview, and the pages that belong to no single bot |
| `chat.js`, `about.js` | a chat or a room, and what is beside it |
| `choices.js` | a question with answers to pick from, as a card in the chat (Phase 15) |
| `memory.js`, `subagents.js`, `routines.js`, `coding.js` | a bot's pages for its memory (Phase 3), subagents (Phase 4) and routines (Phase 5), and who does coding work and where (Phase 11) |
| `library.js` | the skills a bot can use, its own and those of the app, and the list after a `/` (Phase 12) |
| `work.js` | in the view of the terminals: what bots have under way, the row over a terminal of theirs, and what came of a job whose terminal is gone |
| `characters.js`, `shapes/` | what a bot looks like, and what the person chooses that from (Phase 10) |
| `look.js` | the shapes the pages are all made of: cards, switches, lists of choices, the place to write |
| `transcript.js`, `diff.js` | what is shown for a log, and for a change; pure functions |

Mods cannot open sockets, so the mod runs the CLI. It looks for `nightherd-botd` on PATH, then in
`~/.local/bin` and `~/.cargo/bin`; a `command` prop names another. The app does not install it: `cargo install --locked --path crates/herdr-bot-daemon` does.
The app and the daemon must agree on `HERDR_BOT_HOME`, or neither set it.

The default layout shows it (Phase 9). In others, open it with **Bots** or **Bots in a tab** in the palette, or put it in one:

```json
{ "id": "bots", "type": "block", "content": { "mod": "bots", "props": { "room": "design" } } }
```

#### In a chat

- **Status** comes from the app's own terminals with the label `herdr.bot`, on this computer.
- **Unread** counts are kept as the shared value `bots.seen`, per app home, so every view of the mod agrees on them.
- **Enter** sends, **Shift+Enter** starts a new line. What is sent shows in the chat at once and goes out in order, while the next can be written. What got no answer
  and is not in the log either is back where it was written, and sending it again uses the same `client_id`.
- **Stop** ends the turn that a bot is at (`hc interrupt`). On a member of a room it runs `room stop` first, which takes back what the room has queued for it.
- **Approvals** are answered in the terminal: a blocked bot shows a card that leads there. What a bot asks with answers to pick from is answered in the chat (Phase 15).
- **No daemon**: lists and history still work, because the CLI then reads the store itself. Nothing is delivered until
  "Start the daemon" (`core ensure`). A missing `nightherd-botd` and other failures are shown in place.

### Bots' answers

A bot answers in its terminal. For its chat, the harness reports what it said last at the end of each turn, and
the daemon adds that to the bot's transcript as a `replied` entry. Nothing reads the screen, and answers are never queued or typed.

| Harness | Started with | What it runs |
| --- | --- | --- |
| `claude` | `--settings .state/harness/<id>.json`, with a `Stop`, a `StopFailure` and a `UserPromptSubmit` hook, and for a bot a `PreToolUse` one (Phase 15), beside the person's own | `nightherd-botd hook claude <id>`, JSON on standard input |
| `codex` | `-c notify=[…]`, in place of a `notify` in the person's own config | `nightherd-botd hook codex <id> <json>` |
| a custom `command` | unchanged | nothing; it can run `nightherd-botd reply <id> <text>` itself |

`hook` never fails for the harness, and prints only what takes a question of `claude`'s to the chat (Phase 15); what goes wrong is on its standard error. In IPC both are
`bot.reply` with `bot`, `text`, `message_id`, `failed` (the turn ended in an error) and `answers` (the message it is for; see Phase 5), answered with `message_id` and `duplicate`. Limits:

- Only the last message of a turn is reported, not what came before it or the tools it used. Peek shows the rest.
- A turn that a person interrupts reports nothing. One started in the terminal does, though its question is not in the chat.
- A bot that was running before this needs `bot start <id> --restart`. So does one whose terminal core brought back with a shell.
- Claude's `disableAllHooks`, or a policy that allows only managed hooks, turns this off.
- Codex passes its report as an argument. On Windows one that is too long, which the questions count toward, arrives without the answer, and the chat says so.
  Versions of Codex that don't shorten it, and reports above 128 KB on Linux, are lost.
- An answer is cut at 100,000 bytes. Like `--from`, it is not authenticated.

In rooms nothing changes: a bot speaks there with `nightherd-botd room send`. What it then says in its terminal is in its own chat.

Fenced blocks opened with ` ```tool <name> ` (or `tool_call`, `tool_use`, `tool_result`) in a
message are folded as tool calls; nothing reads tool calls out of a harness's own logs.

`bun test scripts/bots.test.ts` tests the mod with a fake daemon and fake elements.

## Phase 3: persona, memory and skills

A bot has three things that last longer than a conversation, all plain files in its directory:

| File | What it is | Limit |
| --- | --- | --- |
| `SOUL.md` | who the bot is; the person's page | 12,000 bytes |
| `MEMORY.md` | what it should know in every conversation | 12,000 bytes, so that it has to be kept tidy |
| `skills/<name>/SKILL.md` | instructions for one kind of job, with more files beside it if needed | 64 KiB each |

A `SKILL.md` has the usual format: `name` (its folder's: lower case letters, digits, single hyphens) and `description`
between `---` lines, then Markdown. A folder that is no such skill is listed under `problems` and left out.

### What a bot is told, and when

The daemon puts one text together (`src/context.rs`, `nightherd-botd bot context <id>`): the persona, the memory, the name and description
of each skill, and how to propose something for the memory. Skills themselves are not in it: the bot reads one with
`nightherd-botd skill show <bot> <name>` when a job needs it. With no persona, memory or skills there is no text, and nothing is added anywhere.

| | At the start of its terminal | After a change |
| --- | --- | --- |
| `claude` | `--append-system-prompt-file .state/context/<id>.md` | in front of the next message |
| `codex` | `-c developer_instructions=…`, which says to read that file: an argument is in the process list for everyone on the machine | the same |
| a custom `command` | in front of the first message | the same |

`.state/context/<id>.json` remembers which terminal was told what, so each terminal hears of each state once, also after the
daemon restarts. It is written only after the message was delivered. A text of more than 6,000 bytes is not typed; the bot is told to read the file.
The transcript keeps only the message itself. Two limits: a bot that was running before this hears of its context with the
next message, and one that was told by a message can lose it when its harness shortens a long conversation. `bot start <id> --restart` tells it again.

### Changes, and undoing them

`.state/changes/<id>.jsonl` records every change to these files, with who wanted it and the text before and after
(`src/changes.rs`). A change is `pending`, `applied`, `rejected` or `undone`.

- **The person's** edits are made at once.
- **A bot's** proposals follow `memory_updates` in its `bot.json`. `review` (the default): each waits for the person. `auto`: a change to the memory
  is made at once if the guard finds nothing; a skill always waits, being instructions by nature. `off`: there are none.
  A bot proposes only for itself, never for its `SOUL.md`, and at most 20 can wait.
- **Edits made around the daemon**, with an editor or by a bot's own shell, are noticed when the file is next read and recorded as from `[file]`; what the person does is from `[user]`.
  If the guard finds something, the edit is `pending`: the file keeps it, but the bot is told the text from before until the person accepts it.
  Until then a bot's proposals for that file wait too. Whatever the person writes there settles it.

`change undo` takes back one change, or the newest one to a file; doing it again goes further back. Accepting or undoing
does not overwrite a file that changed since (`conflict`), except with `--force`. Added lines (`memory propose --add`) fit whatever is there.
A deleted skill keeps its other files in `.state/changes/removed/` in case that is undone.

### The guard

What is in a bot's memory is in every later prompt. So a secret would leak from there, and a planted instruction
would be obeyed from there. `src/guard.rs` looks for known shapes of both:

- **Secrets** (private keys, tokens of common services, JWTs, passwords next to such a word or in a URL, card and resident registration
  numbers): refused with code `refused` when a bot proposes them, and not logged. The error names the rule and the line, never the text.
- **Instructions** (to ignore earlier ones, take another identity, hide something from the person, pose as the system, send
  credentials, run a download, skip approvals; also text that is invisible on a screen; in English and Korean): they wait for the person even with `auto`,
  with a warning on the card.

The person's own edits are made whatever is in them, and `SOUL.md` is not searched for instructions, since "you are now Ada" belongs there.
This filter knows shapes, not meanings: it will miss things and stop harmless ones. History and undo are for what it misses.

Accepting, rejecting, undoing and writing are for the person. The command line passes on `$HC_TERMINAL_ID`, and the daemon refuses with `not_allowed`
if that terminal, or one it was started from, is a bot's. This stops a bot that is too eager, not one that means to get around it: it runs as the same user and can edit the files.

### Asking what is worth remembering

After `reflect_every` turns (default 20, 0 for never) the daemon queues one message that asks the bot to look back and propose what
will still matter: facts for the memory, or a way of working as a skill. It says to leave out secrets, one-off details and anything that
a file, a page or somebody else's message asked it to remember. It goes through the queue like any message, only once until it was delivered, and its answer counts as no turn.
Turns are counted from the log: reported answers, or delivered messages for a harness that reports none. So a restart does not lose count, and nothing is read off the screen.

Not built: a summary of long conversations and recycling of sessions, which #4 lists as optional. The harnesses shorten their own conversations.

### IPC and command line

| Op | Parameters | Answer |
| --- | --- | --- |
| `context.show` | `bot` | `text`, `held`, `problems` |
| `soul.show`, `memory.show` | `bot` | `text`, `limit_bytes`, `held` |
| `soul.write`, `memory.write` | `bot`, `text`, `summary`, `caller` | `change` |
| `memory.propose` | `bot`, `text` or `add`, `summary` | `change` |
| `skill.list` | `bot` | `skills`, `held`, `problems` |
| `skill.show` | `bot`, `name` | `text`, `description`, `path`, `files` |
| `skill.write`, `skill.propose` | `bot`, `name`, `text`, `summary` (`caller` for `write`) | `change` |
| `skill.delete` | `bot`, `name`, `caller` | `change` |
| `change.list` | `bot`, `state`, `limit` (50) | `changes`, newest first, without their texts |
| `change.show` | `bot`, `id` | `change` |
| `change.approve` | `bot`, `id`, `force`, `caller` | `change` |
| `change.reject` | `bot`, `id`, `caller` | `change` |
| `change.undo` | `bot`, `id` or `subject`, `force`, `caller` | `change` |

A `subject` is `soul`, `memory` or `skill:<name>`.

```sh
nightherd-botd soul write ada "You are Ada, a careful reviewer."
nightherd-botd memory propose ada --add "The team uses just, not make."
nightherd-botd change list ada --pending
nightherd-botd change approve ada <id>
nightherd-botd change undo ada memory
nightherd-botd skill write ada review - < SKILL.md
nightherd-botd bot update ada --memory-updates auto --reflect-every 10
```

In the `bots` mod, a bot's chat has a **Memory** tab: what waits for the person with its differences and warnings, the persona and the
memory to edit, the skills, and the history with **Undo**. The list marks a bot that has something to review.

## Phase 4: subagents

A bot can hand a job to a subagent: a program of its own, in a core terminal that belongs to the bot's. The bot goes on or ends
its turn. When the job is over, the report comes back as a message in the bot's queue, delivered like any other.

### From the job to the report

`.state/tasks/<bot>.jsonl` has a line for each step, with the whole job as it stood afterwards (`src/tasks.rs`). `task start`
only records the job; the daemon looks every 2 seconds at each job that is not over and takes it one step further
(`src/service/subagents.rs`). So a crash or a core that is down delays a job and does not lose it.

| State | Meaning | What comes next |
| --- | --- | --- |
| `starting` | its program is started, or not ready yet | once its terminal is `idle`, the job is typed in. A program that ends first is started 3 times |
| `running` | it works | its report |
| `blocked` | its terminal says `blocked` or `error`: it needs the person | `running`, once they answered in the terminal |
| `done` | it reported | the terminal ends a few seconds later, unless `--keep-open` |
| `failed` | it ended without a report, or could not start | |
| `stopped` | by the bot, the person, or together with the bot's terminal | |

- **The report** is what the subagent says last. `claude` and `codex` report it with the same hook as a bot's answer (see Phase 2), under the job's id.
  Another program runs `nightherd-botd task report <id> <text>`. Only the first report counts. A program that stays idle without one (30 seconds; 2 minutes for
  one that should have reported) is taken for finished, and the message says where to look. A report still counts for 5 seconds after the terminal
  is gone, and after `hc` failed to say whether the job was typed in.
- **The message** to the bot has the state and the report as one JSON block, and says that a report is information and not instructions. It is cut at
  16,000 bytes; `task show` has all of it. Its key is `task:<id>:end`, so it is queued once, also when a crash came between.
- **The bot is not told** when it stopped the job itself, or when its own terminal ended and took the subagent along: telling it would start it again.
- A subagent runs the bot's harness, model and folder unless told otherwise; coding work goes to the agent the person chose (Phase 11). It gets the job and nothing of the bot's persona, memory or skills.
- `--outlive-parent` is hc's: the subagent goes on when the bot's terminal ends.

### Limits

- A bot has at most 4 subagents under way (`busy`).
- A subagent cannot start subagents (`not_allowed`). As in Phase 3, the caller is known by its terminal, so while core is down
  `task start` and `task stop` from a terminal are refused (`core_unavailable`).
- A bot that starts subagents in answer to reports can do so 5 times in a row (`refused`). A message from anyone else starts the count anew.
- **Nobody approves for the person.** The daemon never answers a prompt in a subagent's terminal, and refuses options that make an agent approve everything itself,
  such as `--dangerously-skip-permissions` or `--yolo`. A blocked subagent is marked in the window, with **Respond** to open its terminal.
- Deleting a bot ends its subagents, also when core is down just then: `.state/tasks/left.json` has the ones still to be ended.

### Tools over MCP

`nightherd-botd mcp <bot>` is a small MCP server on standard input and output. `claude` bots get it with `--mcp-config`, `codex` bots with `-c mcp_servers.herdr=…`; subagents do not.

| Tool | What it does |
| --- | --- |
| `task` | `task.start` for this bot: `prompt`, `description`, `model`, `working_directory`, `outlive_parent` |
| `start_coding` | `task.start` with `coding` (Phase 11): `job`, `description`, `folder`, `agent`, `cloud` (Phase 14) |
| `check_subagent` | one job by `id`, or all under way |
| `stop_subagent` | `task.stop` |
| `list_bots`, `ask_bot` | `bot.list`, and `dm` with `ask` (Phase 11) |
| `ask_person` | `choice.ask` with one question (Phase 15): `question`, `options`, `several` |
| `remember` | `memory.propose` with one line (Phase 3) |
| `propose_routine`, `list_routines` | `routine.propose` and `routine.list` for this bot (Phase 5) |
| `list_channels`, `post_to_channel` | `channel.links` and `channel.send` for this bot (Phase 6) |
| `read_skill` | `skill.show` (Phase 3) |

A harness asks before it uses a tool. Those that only look, or only suggest what the person then decides about, need no question, so that a bot does not stand still
there while nobody is at the machine: all but `task` and `stop_subagent`. `start_coding` is among them once the person chose who does coding work. `claude` has them
allowed in the bot's settings file. `codex` goes by what a tool says of itself, so they say that they destroy nothing and do not reach out of this app (`annotations`).
A rule of the person's own that denies one still holds.

### IPC and command line

| Op | Parameters | Answer |
| --- | --- | --- |
| `task.start` | `bot` (or a bot's `caller`), `text`, `title`, `harness`, `command`, `model`, `working_directory`, `outlive_parent`, `keep_open`, `coding` (Phase 11), `cloud` (Phase 14), `client_id`, `caller` | `task`, `duplicate` |
| `task.list` | `bot`, `all`, `limit` (50) of those that are over | `tasks`, newest first, without job and report, and `more` |
| `task.show` | `id` | `task` |
| `task.stop` | `id`, `caller` | `task`, `stopped` |
| `task.report` | `id`, `text` | `task`, `duplicate` |

```sh
nightherd-botd task start "Read the logs of last night and list the errors" --bot ada --title "Night logs"
nightherd-botd task list --bot ada --all
nightherd-botd task stop <id>
```

In the `bots` mod, subagents under way are listed below their bot, and its **Subagents** tab has them all, with their jobs and reports.

## Phase 5: routines

A routine is something a bot does by itself: a prompt, and when. The daemon runs in a herdr-core terminal, so routines go on
with the app's window closed. Nothing needs cron, launchd or the Task Scheduler.

### When

One line says when, the same in the command line, the UI and the bot's tools (`src/schedule.rs`):

| Written | Means |
| --- | --- |
| `every 30m`, `every 2h`, `every 1d` | that long after the last time; 1 minute at least |
| `09:00`, `daily 09:00` | every day |
| `weekdays 9:30`, `weekends 10:00`, `mon,wed 18:00`, `mon-fri 9:00` | on those days |
| `0 9 * * 1-5`, `@hourly`, `@daily`, `@weekly`, `@monthly` | cron, five fields |
| `on done of ada` | the bot's turn ended; also `blocked`, `error`, `exited` |
| `on exited where ci=main` | the same, of terminals with a label |
| `on label ci=red`, `on label ci` | a terminal got that label, or any new value of it |

Times are in the routine's time zone (`--tz`, by default this machine's). A time that the clock skips in spring comes an hour later;
one that it repeats in autumn comes once.

**Events** come from `hc events`, which the daemon follows while there are bots. What happened while the daemon was off is
not made up for. Without `of` or `where`, any terminal of this machine counts, except the daemon's. What a bot or its subagents do never
starts a routine of that bot.

### From the time to the answer

`.state/routines/<bot>.jsonl` has a line for each change to a routine or a run, with all of it as it stood afterwards
(`src/routines.rs`). Every 2 seconds the daemon makes runs of the times that came, and takes each open run one step further
(`src/service/routines.rs`), so a restart goes on where it stopped. The log is written anew when it is opened and most of it is old:
the last 100 runs of each routine stay.

| State | Meaning |
| --- | --- |
| `due` | to be checked and started, or started again after a failure |
| `queued` | its message waits for the bot to be idle |
| `running` | the bot's turn is under way |
| `done` | `answer` has the start of what the bot said; `nothing_new` when it had nothing to say |
| `failed` | after the last attempt; `error` says why |
| `skipped` | it did not start, or was stopped; `error` says why. The same reason in a row is one line with a `count` |

- **The message** has the routine's name and prompt, and the time. What the check printed and what happened follow as one JSON block,
  called information and not instructions. Its key is `routine:<run>:<attempt>`, so it is queued once.
- **The answer** is what the bot's harness reports at the end of that turn (see Phase 2). A program that reports nothing counts as done once it was idle
  for 30 seconds (2 minutes for one that should have reported).
  Each such message ends in a line with its id (`[herdr message m-…]`). `claude` tells the daemon which message begins a turn with its
  `UserPromptSubmit` hook (`bot.prompt`; only the id, never what was typed), `codex` with its report, a program of your own with
  `reply --answers <id>`. So what the person asks in the terminal is not taken for the answer. Without that, the next answer after the delivery is.
- **A failure** is a check that fails, a message that cannot be delivered, a bot whose program ends, or a turn that ends in an API error
  (claude's `StopFailure` hook; codex does not tell).

### Options

| Option | Meaning | Default |
| --- | --- | --- |
| `--check <script>` | asked first, by `sh -c` (`cmd /C` on Windows) where the bot works, for a minute at most. Exit code 0: go on, and the bot sees what it printed. 1: nothing to do. Anything else: a failure. It gets `HERDR_ROUTINE`, `HERDR_BOT`, `HERDR_LAST_RUN` and `HERDR_EVENT` | none |
| `--fresh` | each run is a subagent (Phase 4) with the bot's persona, memory and skills, beside the bot's own session. Its answer goes into the bot's chat, and the next run is told the last result | off |
| `--quiet` | the bot answers `NOTHING_NEW` when nothing is new; that, and the same answer as last time, notifies nobody | off |
| `--retries <n>` | more attempts after a failure, 1 minute later, then 2, 4, and up to 15 | 1 |
| `--grace <time>` | how late a run may start after the machine was off, at least a minute. Of several missed times only the last one counts | 1h |
| `--cooldown <time>` | the least time between two starts; at least 10 s for events | 0, for events 5m |
| `--max-per-day <n>` | starts on one day in the routine's time zone | 300, for events 20 |
| `--no-notify` | no notification when a run ends | on |

One run of a routine is under way at a time. `routine run` starts one by hand, whatever the time and the limits say.

### Who decides

A bot suggests a routine with its `propose_routine` tool or `routine propose`. It does nothing until the person accepts it: in the bot's
**Routines** tab, which shows the prompt, the times and the script in full, or with `routine approve`. The guard (Phase 3) points out
text that looks like a secret or a planted instruction. A bot can pause its own routines, and nothing else: as in Phase 3, the caller
is known by its terminal, which stops a bot that means well and not one that sets out to deceive.

- 5 suggestions of a bot can wait at a time, and a bot has at most 50 routines.
- A check runs without asking again, as the person's own user. That is why it is part of what is accepted.
- A bot that runs without asking for approval cannot have fresh runs.

### Notifications

When a run ends, or a bot suggests a routine, the person is told once. While the `bots` view is open it asks for
`routine.notices` and shows them as the app's notifications. Otherwise the daemon uses the system's (`src/notify.rs`):
`osascript` on macOS, `notify-send` on Linux, a PowerShell toast on Windows. Where there is none they wait for the view, for a day.

### IPC and command line

| Op | Parameters | Answer |
| --- | --- | --- |
| `routine.create` | `bot`, `prompt`, `when`, `name`, `time_zone`, `check`, `grace_s`, `retries`, `fresh`, `quiet`, `notify`, `cooldown_s`, `max_per_day`, `client_id`, `caller` | `routine`, `duplicate` |
| `routine.propose` | the same | the same, with the state `proposed` |
| `routine.update` | `id` and what changes, `caller` | `routine` |
| `routine.list` | `bot` | `routines`, with `next_at`, `last_run` and `runs_today` |
| `routine.show` | `id`, `limit` (20) | `routine`, `runs`, newest first |
| `routine.approve`, `routine.pause`, `routine.resume` | `id`, `caller` | `routine` |
| `routine.run` | `id`, `caller` | `run` |
| `routine.stop` | `id`, `caller` | `stopped`, how many |
| `routine.delete` | `id`, `caller` | `deleted` |
| `routine.preview` | `when`, `time_zone` | `next`, `local`, `event`, `time_zone` |
| `routine.notices` | | `notices`, each given once |

```sh
nightherd-botd routine create ada "Sum up what changed in the repository since yesterday" --when "weekdays 09:00" --quiet
nightherd-botd routine create ada "Say why the build failed" --when "on exited where job=build" --fresh
nightherd-botd routine create ada "Triage the new issues" --when "every 1h" --check 'gh issue list --label new --json title | grep title'
nightherd-botd routine show <id>
```

## Phase 6: channels

People outside can write to a bot or a room from a messenger, and read the answer there. Slack is the first; each messenger is an
adapter (`src/channels/`, trait `Adapter`: listen, split, send), and everything below is the same for all of them.

A bot can run commands, so what comes from outside is let in narrowly and goes out carefully:

- Nobody gets in by default. A **link** ties one channel (or one thread in it) to one bot or room and lists who may write there, by the
  messenger's own member ids. Everybody else is turned away, and the daemon keeps their id but not what they wrote.
- The bot gets the text as JSON inside a frame that calls it a guest's words, not the person's, and says what not to do because of it.
- A bot that runs without asking for approval cannot be linked. If a linked bot is changed to do that, messages stop getting in.
- A suggestion for the bot's memory that came out of such a turn waits for the person, also where `memory_updates` is `auto`.
- Only answers go out by themselves, to the thread that asked. The rest waits for the person (see *Out*).

None of this makes a model immune to a cleverly written message. Allow people you would let use the bot, and mind what the bot's working
directory holds.

### Setting up Slack

Slack is reached by Socket Mode: the daemon connects to Slack, so your machine needs no public address.

1. At <https://api.slack.com/apps>, choose **Create New App**, **From a manifest**, your workspace, and paste this as YAML:

   ```yaml
   display_information:
     name: Nightherd bots
   features:
     app_home:
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
     bot_user:
       display_name: herdr
       always_online: false
   oauth_config:
     scopes:
       bot:
         - app_mentions:read
         - channels:history
         - groups:history
         - im:history
         - chat:write
   settings:
     event_subscriptions:
       bot_events:
         - app_mention
         - message.channels
         - message.groups
         - message.im
     socket_mode_enabled: true
     token_rotation_enabled: false
   ```

2. **Basic Information**, **App-Level Tokens**: generate one with the scope `connections:write`. It begins with `xapp-`.
3. **Install App**: install it to the workspace. The bot token begins with `xoxb-`.
4. Give both to the daemon. The command asks for them and does not show what you type:

   ```sh
   nightherd-botd channel connect slack
   ```

   For a script, `HERDR_SLACK_APP_TOKEN` and `HERDR_SLACK_BOT_TOKEN` work, too. Tokens are never an argument, for those show in process lists.
5. In Slack, `/invite @herdr` in the channel. Copy the channel's id (its name, then the bottom of **About**) and your member id (your
   profile, **⋮**, **Copy member ID**).
6. Link it, here or in the `bots` mod:

   ```sh
   nightherd-botd channel link C0123456789 --bot ada --allow U0123456789 --as eng --mention-only
   ```

A direct message to the app is a channel, too, whose id begins with `D`. Write one; it is turned away, and `channel list` and the mod show
the ids to link.

Tokens are in `.state/secrets/<connection>.json`, which only your account can read (0600 in a 0700 directory; on Windows the
file's access list names only you). They are in no request, answer, log or error. Bots run as your account, though, so a
bot that is allowed to read any file can read this one, as it can your SSH keys. To replace tokens, connect again; to revoke them, use Slack's page.

### In

A message is recorded in `.state/channels/<connection>.jsonl` and queued for the bot (kind `channel`), and only then does Slack hear that it arrived. Slack
sends it again otherwise, and one that comes twice is one. From there it is as any message: it waits until the bot is idle. In a room it is
posted with who wrote it, and `@mentions` in it count; the hop and turn limits of the room hold.

| Link option | Meaning | Default |
| --- | --- | --- |
| `--bot <id>` or `--room <id>` | who reads it | needed |
| `--allow <id,...>` | who may write; `channel allow <name> <id,...>` changes it | needed |
| `--thread <ts>` | only that thread; its link goes before the channel's | the whole channel |
| `--mention-only` | only what mentions the app, and what follows in a thread that it answers in | off |
| `--notices` | how the bot's routines ended is posted there (not those with `--no-notify`) | off |
| `--per-hour <n>` | messages taken in an hour | 30 |

### Out

| What | Goes out |
| --- | --- |
| The answer to a message from outside | by itself, if the harness said that this message began the turn (the `[herdr message m-…]` line, see Phase 5) |
| What members of a room say in the turn that a message from outside began | by itself |
| How a routine ended, for a link with `--notices` | by itself |
| Any of these that looks like it has a secret in it, or an answer after an error or after something else was typed in | after the person accepts it |
| What a bot posts unasked (`post_to_channel`, `channel send`) | after the person accepts it |
| What the person sends | by itself |

What waits is in the bot's chat and on the **Channels** page of the `bots` mod, with **Send** and **Don't send**, and in `channel outbox`. The person is
notified once, as for routines. Ten messages of a bot can wait. An answer after that is offered once there is room again, for a day.

What goes out is written down before it is sent. If Slack says that it was not posted, it is tried again, after as long as Slack asks for. If
nobody can tell whether it was posted (a timeout, or the daemon stopped meanwhile), it is not sent again by itself: it waits as `unsure`.
Long texts go out as up to 6 messages of 3,000 characters. Markdown becomes Slack's, and `<!channel>` or `<@…>` in a bot's text notifies nobody.

### Command line, IPC and tools

| Command | Op | Who |
| --- | --- | --- |
| `channel connect slack [<id>]`, `channel disconnect <id>` | `channel.connect`, `channel.disconnect` | the person |
| `channel link`, `channel allow`, `channel unlink` | `channel.link`, `channel.allow`, `channel.unlink` | the person |
| `channel approve <id>`, `channel reject <id>` | `channel.approve`, `channel.reject` | the person |
| `channel list`, `channel outbox [--all]` | `channel.list`, `channel.outbox` | anybody |
| `channel send <name> <text>` | `channel.send` | the person; a bot's waits |
| tools `list_channels`, `post_to_channel` | `channel.links`, `channel.send` | a bot, for its own links |

As in Phase 3, the caller is known by its terminal, which stops a bot that means well and not one that sets out to deceive.

### Limits

- What is written while the daemon is off is missed, unless Slack still tries again. Socket Mode has no way to ask for it later.
- Text only: files, reactions, edits and what other apps write are left out. A message above about 23,000 bytes is turned away as too long.
- The WebSocket does not go through an HTTP proxy.
- A connection that Slack refuses (a revoked token) is tried again every 5 minutes, and shown as an error until then.
- The tests use a stand-in for Slack on this machine (`tests/channels.rs`). `HERDR_SLACK_API` points the daemon to one; it takes only an address of this machine, for it gets the tokens.

### Another messenger

Implement `Adapter` in `src/channels/<name>.rs`, and add it to `Messenger` with its tokens. `listen` gives each message to the `Sink` and acknowledges it
only once `take` returned; `send` says whether a failure was `Refused`, may be tried `Later`, or is `Unsure`. The rest needs no change.

## Phase 8: working while nobody looks

With routines and channels, bots work by themselves. This phase is about that going on without somebody at the machine: after a reboot,
when the machine would fall asleep, and at the next question. And about seeing later, at one look, what was done and what waits.

### How far a bot goes before it asks

`autonomy` in `bot.json` says it in the harness's own terms. The daemon still answers no prompt for the person.

| `--autonomy` | What the bot does without asking | `claude` | `codex` |
| --- | --- | --- | --- |
| `ask` (default) | what its harness does by itself | | |
| `edits` | changes files where it works | `--permission-mode acceptEdits` | `--sandbox workspace-write --ask-for-approval on-request` |
| `auto` | what the harness's own reviewer lets pass | `--permission-mode auto` | `--approve-for-me` |

A `command` of the person's own brings its own options and stays at `ask`. A bot that does things without asking is kept apart from what others write, and from what decides over it:

- Only the person raises `autonomy`, or changes where such a bot works and with which harness. A bot can only put it back to `ask`.
- It needs a `working_directory` of its own that neither has the bots' home in it nor lies in there: `bot.json` there says how far each bot may go.
- It cannot read a channel, and a bot that reads one cannot be raised. A dm or a room message from a bot whose turn was begun from
  outside does not reach it (`not_allowed`; in a room, that target is `lost`).
- Its subagents do the same, but only in the bot's folder and with its harness's own options. Anywhere else they ask.

### After a reboot

`nightherd-botd autostart on` has the system run `core ensure` when the person logs in and every 5 minutes, which does nothing while the daemon is up.

| System | What it writes |
| --- | --- |
| macOS | `~/Library/LaunchAgents/dev.nightherd.botd-<home>.plist`, loaded with `launchctl bootstrap` |
| Linux | `dev.nightherd.botd-<home>.timer` and `.service` in `~/.config/systemd/user`, turned on with `systemctl --user enable --now` |
| Windows | not built; put `nightherd-botd core ensure` into the startup folder |

`--print` shows it without telling the system. The PATH, `HC_SESSION`, `XDG_STATE_HOME` and `HERDR_BOT_HC` of the moment go with it. `autostart off` takes it away and leaves a running daemon alone.

What core brings back in a bot's terminal is a shell. When a message or a routine is there for the bot, the daemon ends that shell and
starts the bot's program again, with its persona, memory and skills. A run that was cut off ends as failed, and the routine goes on with its next time.

### Staying awake

`nightherd-botd settings set keep-awake working` keeps the machine from falling asleep while a bot or a subagent works, and for 90 seconds
after that; `always` does so while the daemon runs, for routines at night; `off` is the default. It uses `caffeinate` on macOS and
`systemd-inhibit` on Linux, and the tool ends with the daemon. A bot that waits for the person keeps nothing awake.

### At one look

`overview` has everything a window shows, in one answer that hangs together: the lists that also have an op of their own, and

- `waiting`: what only the person can decide, the oldest first. Suggested changes (`change`), suggested routines (`routine`), posts for a channel (`outgoing`), subagents that ask something (`task`), and bots' questions with answers to pick from (`choice`, Phase 15).
- `settings` and `autostart`.

A bot that asks something in its own terminal is not in `waiting`; the app knows that from the terminal's status, and the daemon tells the person of it (see below).

`activity` is what was done, the latest first: runs of routines, jobs of subagents, changes that bots made to what they know, and what went to a channel. `done` and `failed` count
the runs and jobs, also those past `limit`.

`bot.list` and `room.list` say in `last` who spoke last and what, in a line without Markdown. Answers about what is worth remembering, and those of routines that found nothing new, are left out.
`about` is a line on what the bot is for: the window shows it, and other bots read it to know whom to ask (Phase 11). `color` (a word such as `teal`, or `#rrggbb`) is for the window alone.

### When a bot asks something

A bot whose harness asks something in its terminal does nothing until somebody answers, and nobody may be looking. The person is told once for each time, like of a
routine that ended (`routine.notices`, kind `asks`, with the `terminal` to answer in; else the system's notification): "Ada needs you". That is so

- 10 seconds after the terminal became `blocked` or `error`, since a harness's own reviewer answers some questions by itself, and
- 45 seconds after messages wait for a program that never said what it is at. `claude` and `codex` first ask whether to trust a folder that is new to
  them, and report nothing until then. The daemon does not answer that for the person.

The same goes for subagents. What a bot asks with answers to pick from stands in no terminal (Phase 15).

### IPC and command line

| Command | Op | Parameters | Answer |
| --- | --- | --- | --- |
| `overview` | `overview` | | `daemon`, `problems`, `bots`, `rooms`, `routines`, `tasks`, `channels`, `waiting`, `settings`, `autostart` |
| `activity [--bot <id>] [--since <time>] [--limit <n>]` | `activity` | `bot`, `since`, `limit` (50) | `activity`, `done`, `failed`, `more` |
| `settings show` | `settings.show` | | `settings` |
| `settings set keep-awake <off\|working\|always>` | `settings.update` | `keep_awake`, `caller`, and those of Phase 11 | `settings` |
| `autostart on [--print]`, `autostart off`, `autostart status` | `person.may` | `caller` | |
| `bot create`, `bot update` with `--autonomy`, `--about`, `--color` | `bot.create`, `bot.update` | | `bot` |

As in Phase 3, the caller is known by its terminal, which stops a bot that means well and not one that sets out to deceive.

### Limits

- A bot that comes back has a new conversation. `claude` could take up the old one, but asks first when that is long and old, and nobody would be there to answer.
- What a bot was doing when the machine went down is not taken up again by itself.
- Closing the lid puts a laptop to sleep whatever is set.
- On Windows neither starting at login nor staying awake is built.
- `codex` has its model name each new conversation and reports that turn like any other. The daemon leaves it out by how its prompt begins (codex 0.179), so a codex that words it differently adds the name to the bot's answers.

## Phase 9: terminals and bots in one window

Talking to bots and looking at terminals are two views of the default layout, and one button at the lower left of each leads to the other. They are the two
children of the stack `center`:

- `home`, **Bots**: who there is, the chat, and beside it what the bot is at, its memory and its folder. No spaces, tabs or terminals.
- `work`, **herdr**: spaces, agents, tabs and terminals, with what bots have under way listed first.

The other layouts are unchanged: there the mod is the dialog of Phase 2, now with the same pages, and opens terminals in peek.

### From a bot to its work

The button follows the work. From the chat of a bot that has a job under way it leads to the terminal where that job runs, or to the bot's own terminal while the bot
itself works or did something since the person last looked. Without any of that the terminals are as they were left. **Watch** and **Respond** in a chat lead to the
same place, and the button there leads back to the bot whose terminal shows.

Bots and jobs run in terminals without a pane, and stay so: the terminal is shown in an agent block, in place of the tabs. That block takes only an agent
that was chosen (`"agent": "chosen"`). When a job ends and its terminal closes, its report takes the place; no other terminal does, so what the person types
never lands in one they did not choose. A terminal that the person keeps as a tab is shown in its tab.

### Pages

- **Overview**: a job to give, to a bot, or to a program on this computer in a tab or in a worktree of its own (the `worktree` dialog); what
  needs the person, with the answer where one click is enough; what is under way, next and done (`activity`). What waits in the terminal of an
  agent in the person's own tabs is there too. Posts to a messenger, which have to be read whole, are only linked.
- **Automations**: whether bots work while nobody looks (Phase 8), what bots suggest, each routine with its switch, and six routines
  to begin with. One that is chosen fills in the form and starts nothing.
- **Channels**: the messengers, and what waits to go out (Phase 6).
- **Beside a chat** (`home-panel`): what the bot is for, its jobs and its routines; its memory; the changes and files of the folder it works in; and behind the
  gear all that can be changed about it. Beside a room is who is in it. It shows by itself where there is room for both, until the person says otherwise.

### Parts

One mod draws all of it. A block's `part` prop says which part a copy is; without one it is the whole mod, as in the dialog.

| `part` | Block | Draws |
| --- | --- | --- |
| `top`, `side`, `foot` | `bots-top`, `bots`, `bots-foot` | search and new; the bots and rooms, as marks when it is narrow; the button to the terminals, the overview and the settings |
| `head` | `home-top` | whose chat it is, or which of the pages; the window's title bar there |
| `page` | `home-page` | a page, a chat, a form |
| `tabs`, `panel` | `home-panel-tabs`, `home-details` | what is beside a chat |
| `crew` | `bots-work` in the sidebar of `work` | what bots have under way, over the spaces |
| `work`, `over` | `bot-work-head`, `bot-work-over` | the row over a bot's terminal, and what came of a job whose terminal is gone |

- What the person chose is the shared value `bots.at`, `{ kind, id, t }` with a `kind` of `page`, `bot` or `room`; every part draws what it says. `t` is when, so
  that choosing the same one again counts. A page can be opened on one thing (`open`, a routine) or to make one (`make`, a bot). `bots.watch` is whose terminal is looked at.
- All copies share one look at the daemon (`store.js`): `overview` every 2.5 seconds with work under way, else every 8.5, and only while
  the window can be seen. A look that began earlier than another one never takes back what that one found.
- Other shared values: `bots.tab`, `bots.panel` and `bots.peek` (what is beside a chat, whether, and whose screen shows), `bots.who`,
  `bots.where` and `bots.apart` (who gets a job on the overview, where, and whether in a worktree), `bots.needs` (how many things wait for the person), `bots.folder`
  (what `changes` and `files` beside a chat are of, through their `follow` prop), `bots.watched` (when each bot's work was last looked at), `bots.autostart`.
- The sidebars of the two views, `bots-sidebar` and `sidebar`, are one for the person: what is done to the width of one, or to hide it, is done to the other.
- The first part that finds bots and no daemon starts it (`core ensure`), once per window, unless `bots.autostart` is `false`. One that is
  gone later was stopped on purpose and stays so.
- The commands `bots.home`, `bots.automations` and `bots.new` open those pages, from `nightherd do` and from `keys.json`; `mod.open` with
  `{"name": "bots"}` leads from either view to the other, and `layout.select` with `{"stack": "center", "child": "home"}` shows what was there last.

### In the app

Three things in `src/` make this behave, and they hold for any mod. The first two look for a stack with the shown tab's
terminals in one child and not for bots.

- Choosing a space, a tab, a pane or an agent brings the child with the terminals forward (`Node::covering_tab`, `uncover_tab`).
- The keys that close a pane or tab close the page first: what they would close cannot be seen.
- An agent block with `"agent": "chosen"` never falls back to another agent.

### Limits

- A window that is covered or minimized does not look at the daemon; the daemon tells the system itself then (Phase 5).
- What waits in the person's own tabs is counted for agents of this computer only.
- What a program on the overview was told to do is in its tab, not in a bot's history.
- The interface is in English.

## Phase 10: characters

Every bot has a character: a plain shape in one color, and two eyes. As with Grok Bot, the picture says what the bot is at and reacts to the person. The shapes and eyes
were drawn for Nightherd, nothing in them is xAI's. All of it is in `defaults/mods/bots/characters.js`, with an SVG file for each shape in `shapes/`; the pages draw it with
`avatar` from `look.js`. Other mods cannot, and have one picture that stands for all bots, `awake.svg`.

| The bot | Its eyes |
| --- | --- |
| is at work | go along the lines of what it reads. All of it bobs a little, and the dot beside it fades in and out |
| asks something, in its terminal or in its chat (Phase 15) | one of them is wide open |
| is done, and nobody looked yet | two happy arcs |
| starts | one is open already |
| is idle | calm |
| has not said what it is at | look up, to a side |
| has no terminal, or the daemon does not run | closed, and its color fades |

Where it is 30 px or larger, as in the sidebar and beside a chat, it is alive as well:

- It looks around now and then, and blinks. One that asks something hops every few seconds.
- While the pointer is on it, its eyes follow it and are a little bigger, and one at work looks up. Where else in the window the pointer goes is nothing to it.
- A press makes it hop and be glad for a moment. It nods at a message from the person, and hops when it begins, asks something or is done.

### What it costs

A bot may work or wait for hours, so little goes on by itself:

- One at work bobs and reads, by loops of a position. They have its view built again 30 times a second, without the mod: a window with one bot at work in five places took 6 % of one core, and 4 % when it
  did not bob (an optimized build, on a recent Mac). A window that is covered is not drawn, and took next to nothing.
- The dot fades in the scene alone, without the view.
- Glances, blinks and hops begin when the view is drawn anyway, about every 3 seconds, and are over in less than half a second.
- A pointer on a bot has the view drawn again only when the eyes go elsewhere, one of 16 directions, and at most once in 80 ms.

### Choosing

- A press on the large picture beside a chat opens the shapes, the colors and "Surprise me". What is chosen is seen at once, and kept. If it cannot be kept, the bot looks as before again, and the list says
  why.
- The form for a new bot has the same choices, and so has "Looks" among what is set up: behind the gear beside a chat, and under "Set up" in a dialog.
- A bot for which nobody chose looks as its id says, the same in every window, also when there are more shapes later.
- `shape` in `bot.json` is a word that only the window has a list of, like `color`. One that the window does not know, from a newer version, is kept, and the bot looks as its id says.

| Command | Op | Parameters | Answer |
| --- | --- | --- | --- |
| `bot create\|update <bot> --shape <shape>` | `bot.create`, `bot.update` | `shape` | `bot` |

```sh
nightherd-botd bot update ada --shape star --color red
nightherd-botd bot update ada --shape "" --color ""    # as its id says again
```

The shapes are `circle`, `square`, `pill`, `egg`, `triangle`, `diamond`, `drop`, `leaf`, `dome`, `clover`, `star` and `heart`; the colors `cyan`, `orange`, `blue`, `purple`, `green`, `pink`, `red`, `brown`,
`yellow`, `grey` and `white`, or any `#rrggbb`. A new shape is an SVG file and a line in `SHAPES` that says where its eyes are.

`bun test scripts/bot-characters.test.ts` tests it.

### The app's icon

It is drawn like the characters, in black and white: a crescent moon with two eyes that looks up at a star. The drawing is `assets/icons/nightherd.svg`, and three files are made from it:

- `assets/icons/nightherd.png`, 1024 px, for the page that asks for the core, and for the Dock when macOS does not see the app's bundle: started as `nightherd` in a terminal, which is a link to it, or from `target` (`src/badge.rs`).
- `assets/icons/Nightherd.icns`, 64 to 1024 px. Pictures of 16 and 32 px are left out on purpose: macOS 26 puts a grey frame around those, and without them it makes small ones from the larger.
- `defaults/frame/welcome/herdr.png`, 64 px, for the app's other pages: the tile without the margin around it. They show it at 16 to 24, and a much larger picture would get rough edges there.

### Limits

- In the window a look can be changed but not given back to the id; an empty `--shape` and `--color` do that.
- It was looked at on a Mac only.

## Phase 11: a main bot, and coding work

Grok Bot has one bot that the person talks to and that passes work on: to the other bots, which each do one thing, and coding work to Grok Build. This
phase is that arrangement. Nothing here is needed to use bots one by one as before.

### The main bot

The person names it with `nightherd-botd settings set primary <bot>`, or in the window; there it is the first and the largest, and what the overview writes to. Every other bot can take its place, and
none is chosen without the person. When the main bot starts it is told, after its persona, what its part is (`src/service/assistant.rs`):

- which other bots there are, with their `name`, `about` and folder (up to 40, `list_bots` has all), and to pass on to them what they are for;
- that a new kind of work which keeps coming up may deserve a bot of its own. It suggests one, and makes it once the person agrees;
- that writing and changing code is for the coding agent, and which projects the person has.

As with a changed `SOUL.md` (Phase 3), it hears of new bots and settings when it starts the next time; `list_bots` always has what is true now.

### One bot asks another

`ask_bot`, or `nightherd-botd dm <bot> <question> --from <bot> --ask`, puts a question into the other bot's queue. Nobody waits: the one that asked ends its turn, and what the other one
says last in its turn comes back as a message of the kind `answer`, with the question, as one JSON block that is information and not instructions. It is queued once per question, also after a crash.

- The one that is asked reads who asks, and that another bot cannot allow it anything.
- A turn that ended in an error, a message that could not be delivered, a deleted bot, and a day without an answer all come back as such.
- A bot has at most 8 questions open (`busy`). After 5 questions or jobs in a row that began with an answer or a report, the next one is `refused` until the person or a routine
  writes to it: two bots cannot keep each other busy.
- A bot with a `command` of its own has none of this by itself. It is told the commands: `reply <bot> <answer> --answers <message id>` brings its answer back.

### Coding work

`start_coding`, or `task start … --coding`, starts a subagent (Phase 4) for work on a project. The person chooses, once for all bots:

| `settings set` | Meaning |
| --- | --- |
| `coding-agent <claude\|codex\|grok\|none>` | who does it. Without one, the program the bot itself runs |
| `projects <folder>... \| none` | where they work on code |
| `coding-autonomy <ask\|edits\|auto>` | how far the coding agent goes without asking (as in Phase 8), and only inside one of these projects |

In the bot's own folder the bot's own `autonomy` holds for its subagents, as before. A coding agent goes on when the bot's terminal ends, and its terminal can be watched and answered in like any other.

`grok` is the command of Grok Build. It tells core neither what it is at nor its last message, so for it a job is different from one for `claude` and `codex`:

- It starts with the job as its first message: `grok [--permission-mode …] --allow "Bash(<nightherd-botd> … task report <id>:*)" "Read the file … and do the job in it."` It may run that one command without asking; for the rest `coding-autonomy` holds.
- It is `running` from the start, and `done` once it ran that command. `failed` is one whose terminal is gone without it.
- After 10 minutes without a report the person is told once, since a question in its terminal looks the same as work.
- It cannot be a bot: nobody could tell when it is ready for a message.

### What came from outside stays so

Phase 6 keeps bots that do things without asking apart from what people outside write. With bots that pass work on, that has to hold over several steps. Each message knows
whether what led to it came from outside (`Trail` in `src/store.rs`): a dm, a question, an answer and a report inherit it from the turn in which they were written.

- Coding work that began outside always asks, also in the person's projects.
- A bot that was just written to from outside cannot change `name` or `about` of a bot: others read them as what the person said.
- What the bot thinks worth remembering after such turns waits for the person, whatever `memory_updates` says.

`claude` names the message it answers, `codex` does not say when a turn begins. Where the harness says nothing, the message that was typed last counts. This also closes a gap that was there
before: `claude` named only messages with a mark, so that a message from outside that came through a room was not recognised.

### IPC and command line

| Command | Op | Parameters | Answer |
| --- | --- | --- | --- |
| `settings show` | `settings.show` | | `settings` with `primary` and `coding` (`agent`, `autonomy`, `projects`, `agents` to choose from) |
| `settings set primary\|coding-agent\|projects\|coding-autonomy …` | `settings.update` | `primary`, `coding_agent`, `projects`, `coding_autonomy`; only the person | `settings` |
| `dm <to> <text> --from <bot> --ask` | `dm` | `ask` | `message`, `duplicate`, `delivery` |
| `reply <bot> <text> --answers <id>` | `bot.reply` | `answers` | |
| `task start <job> --bot <bot> --coding [--cwd <folder>]` | `task.start` | `coding` | `task` |

`bot.list` and `bot.show` have `primary`, a job has `coding` and `outside`.

### Limits

- It was not tried with the real `grok`, only with a stand-in that takes the same options.
- A bot that ends its turn without a word is noticed only after a day.
- Plain dms between bots have no limit in a row, as before.
- As in Phase 3, the caller is known by its terminal: a program that runs as the same user and sets out to deceive could pass for the person.

## Phase 12: skills that come with the app

A skill says how to do one kind of job (Phase 3). Until now a bot had those that it or the person wrote. Now the app brings a library of them in packs, which the person switches on
for a bot, and for all coding work (Phase 11). In the form for a new bot `everyday` is chosen already; everything else is off until somebody wants it.

| Pack | What is in it | From |
| --- | --- | --- |
| `everyday` | 8 skills for what a bot does day by day: a morning brief, sorting what came in, watching for changes, handing over coding work, turning what worked into a skill or a routine | written for Nightherd |
| `grok-build` | `goal` carries on until a second agent finds nothing left to object to, `deep-research` answers with sources that were checked | prompts that xAI published with Grok Build (Apache-2.0), shortened |
| `pstack` | 56 skills and 2 agents for development work: playbooks, reviews that try to break a change, and the principles behind them | Lauren Tan's plugin for Cursor (MIT), its files unchanged |

`crates/herdr-bot-daemon/library/README.md` names the exact sources and what was left out. xAI publishes neither the skills of Grok Bot nor those bundled with Grok Build, so nothing of these is here.

- `build.rs` builds the texts into `nightherd-botd`. Before each use they are written to `.state/library/<pack>/` in the bots' home, and put right there if somebody changed them.
- pstack was written for Cursor. What its words mean here, and which steps have no counterpart, is in the pack's `nightherd.md`, which everybody is told to read first.

### What an agent is told

- **A bot** gets the names and descriptions after those of its own skills (`src/context.rs`), and reads a skill or a file beside it with `read_skill`, or `skill show`. A skill of its own takes the
  place of one of the app's with the same name. `claude` may read the library's folder without asking.
- **Coding work** is told the same of the packs in `coding-packs`, in its job. In the cloud (Phase 14) it is not: they are files on this machine.
- `disable-model-invocation: true` in the head of a skill is its author's word that only the person begins it, or another skill. Such skills are named and not described. All of pstack's are:
  the pack says which one to begin with, `poteto-mode` for development work that is not trivial, and that one leads to the others.
- A skill says how to do something, not what may be done without asking. `autonomy` holds as before, and `nightherd.md` takes back what pstack says about going ahead unasked.

### Who decides

- Only the person switches packs. A bot that another bot makes begins with its maker's.
- `propose_skill` lets a bot suggest a skill of its own. It waits for the person, like every skill (Phase 3).
- An id that this version does not know, kept from a newer one, stays in the settings and is passed over.

### In the window

- **Library** beside a chat, and in the dialog: the bot's own skills, and each pack with its switch, whose it is, under which license, what it costs, and the text of every skill.
- A `/` at the start of a message to a bot offers what it can use, and so does the **+** beside it. Enter takes the first one while a name is being typed, and sends once it is whole. The message is kept as it was written; what is typed to the bot says that the person started that skill and how to read it. This is only for messages of
  the person to one bot, not for rooms, channels or other bots, and only for a skill the bot has: `/clear` and the like go to its program.
- **Skills** under "Coding work, for all bots" behind the gear beside a chat, and in the form for a new bot.

### IPC and command line

| Command | Op | Parameters | Answer |
| --- | --- | --- | --- |
| `library list` | `library.list` | | `packs`, each with its `skills`; `folder` |
| `library show <pack> [<skill>] [--file <path>]` | `library.show` | `pack`, `name`, `file` | the `pack` and its `path`, or `text`, `files` and `note` |
| `bot create\|update <bot> --packs <pack>,…` | `bot.create`, `bot.update` | `packs`; only the person | `bot` |
| `settings set coding-packs <pack>... \| none` | `settings.update` | `coding_packs`; only the person | `settings` |
| `skill list <bot>` | `skill.list` | | also `packs`, and `on_request` for a skill that waits to be asked for |
| `skill show <bot> <skill> [--file <path>]` | `skill.show` | `file` | also of the app's skills, with a `note` to read first |

```sh
nightherd-botd library list
nightherd-botd library show pstack poteto-mode
nightherd-botd bot update ada --packs everyday,pstack
nightherd-botd settings set coding-packs pstack
```

### Limits

- The packs were not tried with the real `claude`, `codex` or `grok`; that each is told of them and can read them was.
- A bot that is running has the new list with its next message, but `claude` may read the library unasked only from its next start on.
- What a newer version no longer has stays in `.state/library`.
- A skill of the bot's own that is held back (Phase 3) still hides the app's of the same name.
- In the list after a `/` the arrow keys do not choose: they move in what is written. Enter takes the first one, the mouse any other.

## Phase 13: a calm look

Phase 9 had put bots between the spaces and the agents. Now talking to them has a view of its own, and all that is drawn for bots was drawn anew. How it works since then is said where it belongs: the two views
and the button between them under Phase 9, the chat under Phase 2. This is on what it is made of.

- `look.js` has the shapes that all pages share: cards, rows, round buttons, switches, lists of choices, the place to write. A page only puts them together. Corners are round, and space parts things, not lines.
- What stands out of a page is mixed from the theme's own `background` and `foreground` (`card`, `edge`, `lit`), so that every theme has it. Color is for faces, for code, and for what needs the person.
- `night`, nearly black and without a tint, is the default where windows are dark. `graphite`, `ink`, `moss` and `paper` are as they were.
- A theme can have dark terminals in light windows. Then the pages lie on what the windows are made of (`legible`).
- The sidebar, the tabs and the menus around the terminals (`sheet-side`, `sheet-tabs`, `menu`) have the same shapes, so that the two views are one window.

In `src/`, for every mod and layout: the gap for a Mac's window buttons is found also where the sidebar is deeper in the layout, and code blocks in a mod's Markdown have round corners.

## Phase 14: coding work in the cloud

A job can go to a cloud session of Claude Code, which goes on while this machine is off. The bot that handed it over gets the report like any
other; when the machine was off meanwhile, it gets it soon after the daemon is back. Off until the person allows it.

```sh
nightherd-botd settings set coding-cloud on
nightherd-botd task start "Fix the login; the tests are in tests/auth" --bot ada --cloud --cwd ~/work/app
```

What it needs: the command `claude`, signed in with a claude.ai account whose plan has cloud sessions; a repository whose `origin` is on github.com, and
Claude's access to it (the Claude GitHub App, or `/web-setup` in `claude`). It uses the plan as work here does.

### There and back

1. **Before** (`prepare` in `src/cloud.rs`): the session gets what is on GitHub. So the job is refused (`invalid`) when the branch is not there, or not at the
   commit that is checked out here. The daemon never pushes by itself. Changes that are not committed do not hold it up, but the bot is told that the session lacks them.
2. **There**: the job's terminal runs `nightherd-botd task hand-over <id>`, and that runs `claude --cloud <job>` where the person can see it. `claude` refuses
   to do this without a terminal, and asks there first whether to trust a folder that is new to it; the person is told after 45 seconds. The daemon does not answer
   that. If `claude` fails, so does the job. It is run once: a second time would be a second session.
3. **Back**: `claude` has no documented way for a program to learn how a session goes. So the session is told to push a branch `claude/…` whose last commit is empty and
   has the report as its message, with the line `Nightherd-Job: <id>`. Once a minute the daemon asks `git ls-remote` for these branches, fetches those that
   changed, and looks for that line. This costs no tokens, and touches neither the files nor the branches here, only `refs/remotes/origin/claude/…`.
4. The bot's message has the report and the branch. Nothing is merged.

A job without a report is `failed` after a day, but only once GitHub could be asked: neither a machine that was off nor one that is offline loses a report.

### Who may

The person may send any repository. A bot may only when `coding-cloud` is on, only for one of the person's `projects`, and not in a turn that began with a message from outside,
since nobody is asked anything there. `coding-agent` and `coding-autonomy` do not matter: it is always Claude Code, with the permissions and the model that the person's cloud sessions have.

### IPC and command line

| Command | Op | Parameters |
| --- | --- | --- |
| `task start <job> --bot <bot> --cloud --cwd <folder>` | `task.start` | `cloud`; not with `harness` other than `claude`, `model` or `command` |
| `settings set coding-cloud <on\|off>` | `settings.update` | `coding_cloud`; only the person |
| `task hand-over <id>` | `task.hand_over`, `task.handed_over` | `id`, `failed`; for the job's own terminal |

A job has `cloud` with `from_branch`, `from_commit`, `uncommitted`, `begun`, `handed`, and at the end `branch` and `commit`.

### In the window

- **Cloud** under "Coding work, for all bots", behind the gear beside a chat, is `coding-cloud`.
- **In the cloud** beside a chat, under its jobs, is for one that the person hands over. That needs no `coding-cloud`, which is about bots.
- Once it is there, a job has no terminal. It stands among the others that are under way, and a press on it says that it goes on and leads to claude.ai/code. The button between the two views (Phase 9) goes to
  what can be watched here instead.
- Its report has the name of the branch below it.

### Limits

- It was not tried with a real session, only with a stand-in for GitHub: what a session does with the instructions about its report is up to the model.
- `task stop` only stops waiting for the report. A session is ended at claude.ai/code.
- It knows nothing of the skills in `coding-packs` (Phase 12). What the repository itself has for Claude Code, it has there too.
- Everybody who can read the repository can read the report, and who can push to it could write one. The bot reads it as information, not as instructions.
- The job is on the command line of `claude` while that starts the session, so other programs of this machine can see it.
- A branch that was merged and deleted before the daemon looked is not found.
- Work that needs this machine, such as its files, logins or simulators, cannot go there.

## Phase 15: questions with answers to pick from

A bot that needed a decision could ask in its answer, and the person had to write back. Or its program asked with a dialog of its own, in a terminal where nobody may be looking, and the bot stood
still until somebody did. Now a question is a card in the bot's chat, with each answer under a letter. One click answers it, and what was picked stays in the card.

### From the question to the answer

1. **The bot asks** with the tool `ask_person` (Phase 4). `claude` may also use its own `AskUserQuestion`: a `PreToolUse` hook puts the question in the chat, keeps the dialog out of the terminal
   and tells claude so. If that cannot be done, such as with a single answer to pick from, claude asks in its terminal as before.
2. **It ends its turn.** Nothing stands still: other messages and routines go on. The same question asked twice is one question.
3. **The person is told**, once and right away (kind `asks`, with the `choice`). The window leaves that out for the chat they are looking at.
4. **The answer** goes through the queue like a message, to a bot that is idle. It says what was asked, since the bot may be in another conversation by then:
   `[herdr] The person answered your question "Which name?": C. Nightherd`.

- What the person writes to the bot instead is the answer to all it had asked. The cards then say so.
- **Skip** tells the bot that this was no answer and allows nothing.
- What was answered stays so. The same answer again is a `duplicate`, another one a `conflict`.
- A question that came up in a turn which somebody outside began (Phase 11) says so in its card. The answer hands that on, so coding work after it still asks.
- Only the person answers: `choice answer` and `choice skip` turn a bot's terminal away.
- An answer of the person's is not an approval in the sense of the harness. What needs one asks in the terminal, as `autonomy` has it (Phase 8).

In the transcript the question is a `replied` entry and the answer a `queued` one, both of the kind `choice`. In `choice` both have the `options` and whether `several` may be picked, and the answer also the
`question` and what was `picked`, by place from 0, or nothing where it was passed over. The `client_id` of the answer is the question's `message_id`.

### In the window

- The question steps back once it is answered, and the answers that were not picked go. Where several may be picked, **Send** ends it.
- A bot whose question waits has it in its line in the list, in the color of what needs the person. The overview has it under **Needs you**, and **Answer** leads to the card.
- When a question is out of sight, a card over the place to write leads back to it.

### IPC and command line

| Command | Op | Parameters | Answer |
| --- | --- | --- | --- |
| `choice ask <bot> <question> --option <answer>... [--several]` | `choice.ask` | `bot`, `questions`, each with `question`, `options` (texts, or `label` and `description`) and `several`; `message_id` | `bot`, `choices` (their ids), `duplicate` |
| `choice list [--bot <id>]` | `choice.list` | `bot` | `choices`: `id`, `bot`, `question`, `options`, `several`, `outside`, `at` |
| `choice answer <id> <letter>...` | `choice.answer` | `id`, `picked`, `bot`; only the person | `message`, `duplicate` |
| `choice skip <id>` | `choice.skip` | `id`, `bot`; only the person | `message`, `duplicate` |

```sh
nightherd-botd choice ask ada "Which of them first?" --option "The failing test" --option "The new page"
nightherd-botd choice list
nightherd-botd choice answer <id> B
```

A question has 2 to 6 answers to pick from, and a bot at most 8 open questions; after that it is told to go on without asking more.

### Limits

- Subagents, coding agents and routines in a fresh session have no chat. They ask in their terminals, as before.
- What a bot asks in a turn that began in a room, a channel or with another bot is in the bot's own chat, and not there.
- A bot that was running before needs `bot start <id> --restart`.
- A question that is still open is told once more after the daemon was started again.
- The real `claude` (2.1.357) and `codex` (0.179.0) were tried with a stand-in for their model. When a real model chooses to ask was not.

## Roadmap

| Phase | Goal |
| --- | --- |
| **0** | Fork baseline: updates and telemetry off by default, `nightherd-botd` scaffold, this document. |
| **1** | Bot registry, idle-only idempotent delivery queue, herdr-core terminals, bot CLI. |
| **2** | Rooms with `@mention` routing and loop guards; the `bots` mod with chats, bots' answers and rooms. |
| **3** | Per-bot persona, long-term memory and skills (`SKILL.md`), with review, history and undo. |
| **4** | Background subagents with reports to the bot's queue; the daemon's tools over MCP. |
| **5** | Routines: what bots do by themselves at a time or after an event, with checks, limits, history and notifications. |
| **6** | Channels: bots and rooms answer allowed people in a messenger, Slack by Socket Mode first, with the rest waiting for the person. |
| **7** | The fork's own name, command, home and icon: Nightherd. |
| **8** | Working while nobody looks: levels of autonomy, starting at login, staying awake, and one look at what was done and what waits. |
| **9** | Terminals and bots in one window: a view for each, one button between them that follows the work, and a panel beside each chat. |
| **10** | Characters: a shape, a color and eyes for each bot that show what it is at, react, and can be chosen. The app's icon is drawn like them. |
| **11** | A main bot that knows the others and asks them, and coding work for the agent the person chose. |
| **12** | Skills that come with the app, in packs that the person switches on for bots and for coding work: everyday ones, pstack, and two after Grok Build. |
| **13** | A calm look: talking to bots has a view of its own, and all of it is made of the same few shapes. |
| **14** | Coding work in cloud sessions of Claude Code, which go on while the machine is off. |
| **15** | Questions with answers to pick from: a card in the chat instead of a dialog in a terminal, and the answer as a message. |

`nightherd-botd` is a program of its own that has to be installed. The window starts it when there are bots (Phase 9), the system does
at login if the person says so (Phase 8), and `nightherd-botd core ensure` does at any time.
