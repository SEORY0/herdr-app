# Bot architecture

This repository is a fork of [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app). The fork adds Grok Bot-like capabilities while keeping the upstream desktop core small and rebase-friendly.

## Shape

Two layers stay separate:

1. **Built-in mods** in the Herdr window: bots sidebar, chat UI, `@mention` rooms, and other surfaces the person sees.
2. **`herdr-botd`**, a persistent Rust daemon in `crates/herdr-bot-daemon`. It owns the bot registry and the idle-only delivery queue, and later routines and external channel listeners.

The daemon is meant to run as a background process under herdr-core (`hc`). Closing the desktop window must not stop routines, room relays, or channel sockets.

Upstream auto-updates and telemetry stay **off by default** in this fork so a release from `herdrdev/herdr-app` cannot overwrite a customized build. A person can still turn `"updates"` or `"telemetry"` back on in `settings.json`.

## Local development

Never point a source build at a real installed Herdr home. Use a scratch home:

```sh
export HERDR_APP_HOME=/var/tmp/herdr-app-fork
export HERDR_BOT_HOME="$HERDR_APP_HOME/bots"
mkdir -p "$HERDR_BOT_HOME"
```

`HERDR_APP_HOME` selects the desktop app home (settings, mods, control socket). `HERDR_BOT_HOME` selects the bot registry. When `HERDR_BOT_HOME` is unset, the daemon uses `$HERDR_APP_HOME/bots`, else `~/.config/herdr-app/bots`.

Build and talk to the daemon:

```sh
cargo build -p herdr-bot-daemon
cargo test -p herdr-bot-daemon
./target/debug/herdr-botd version
./target/debug/herdr-botd serve
# in another shell, with the same HERDR_BOT_HOME:
./target/debug/herdr-botd status
```

On Unix the control endpoint is `$HERDR_BOT_HOME/herdr-botd.sock`. On Windows the daemon prefers a named pipe and falls back to localhost TCP, writing the port to `$HERDR_BOT_HOME/herdr-botd.port`.

To try it against herdr-core without touching your own, also set `HC_SESSION` to a scratch name.

Keep the desktop app isolated the same way: `HERDR_APP_HOME=... herdr-app --help` talks without opening a window. Do not run a bare `herdr-app` against a home you also use for installed Herdr.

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
    index.json          a summary of the bots, derived, for outside readers
    trash/              deletions in progress
```

`bot.json` has `version` (now 1), `id`, `name`, `harness`, `command`, `model`,
`working_directory`, `labels`, `created_at` and `updated_at` (RFC 3339 UTC).
Phase 0 files have no version: they load with defaults and are upgraded on the next save.
Unknown fields are kept. A newer version is refused, and `bot list` shows such a bot under `problems`.

- `harness` is `claude` or `codex` (run as `codex --no-daemon`); `model` becomes `--model`.
- `command` is an argv used exactly as given, for any harness; `model` is not added to it.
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
one command; commands running at once wait for each other (up to 5 seconds). If a daemon starts in
between, the CLI notices the lock and asks the daemon instead. A starting daemon waits up to
5 minutes for such a command to end, and `core ensure` waits with it.

A deletion first moves the bot's directory to `trash/`, then removes its log. One that was cut short is
finished when the store opens, or before a bot with the same id is created.

### Delivery

States: `queued` → `delivering` → `delivered` or `failed`.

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
| end one | `hc kill --json <terminal>` |
| check core | `hc --version`, `hc server status --json` |

hc is `--hc`, else `$HERDR_BOT_HC`, else found on PATH and in the usual install places.
The `core` path in the app's `settings.json` is not read. Like any hc command, looking for a terminal starts a stopped core.

`herdr-botd core ensure` runs `herdr-botd serve` in a kept terminal labelled `herdr.botd=<home>`.
`--keep` brings a terminal back after a crash or reboot, but usually with a plain shell in it.
So run `core ensure` again then: it replaces the terminal if no daemon answers. For a bot in
that state (`unknown`), use `bot start <id> --restart`.

### IPC

One JSON line each way: `{"op":"bot.show","id":"ada"}` gives `{"ok":true,"bot":{…}}`, a
failure `{"ok":false,"error":"…","code":"not_found"}`. Unknown parameters are refused.

| Op | Parameters | Answer |
| --- | --- | --- |
| `ping` | | `pong` |
| `status` | | `version`, `pid`, `home`, `endpoint`, `bots`, `problems`, `queue`, `core` |
| `bot.create`, `bot.update` | `id`, `name`, `harness`, `command`, `model`, `working_directory`, `labels` | `bot` |
| `bot.list` | | `bots`, `problems` |
| `bot.show` | `id` | `bot` |
| `bot.delete` | `id`, `kill_terminal` | `deleted`, `killed_terminal` |
| `bot.status` | `id` | `id`, `terminal` |
| `bot.start` | `id`, `restart` | `id`, `terminal`, `started` |
| `message.send` | `bot`, `text`, `client_id`, `message_id`, `deliver` | `message`, `duplicate`, `delivery` |
| `dm` | `from`, `to`, and as above | the same |
| `queue.list` | `bot`, `all` | `messages` |
| `queue.flush` | `bot` | `results` |
| `history.list` | `bot`, `limit` (100), `before` (a `seq`) | `bot`, `entries` |
| `core.status` | | `core` |

A dm is typed as `[dm from <id>] <text>` and is in both bots' transcripts. In history, only
the first entry of a message (`queued` or `sent`) carries its text. A message has at most 24,000 bytes, since hc takes
it as a command line argument.

### Command line

```sh
herdr-botd core ensure
herdr-botd bot create ada --name Ada --model opus --cwd ~/code/app
herdr-botd send ada "Look at the login bug" --client-id issue-12
herdr-botd dm ada "Done with the review" --from bob
herdr-botd queue list
herdr-botd history ada --json
```

`--json` prints the IPC answer above, also on failure. Exit codes: 0 done, 1 failed, 2 wrong
usage. `herdr-botd --help` lists everything.

`bot delete` removes the directory, queue and history. The terminal keeps running unless `--kill`.
A delivery under way ends first, so that its prompt cannot reach a new bot with the same id. If that takes
more than 2 minutes, the command fails with `busy` and the bot stays; `--kill` cuts the delivery short.

## Roadmap

| Phase | Goal |
| --- | --- |
| **0** | Fork baseline: updates and telemetry off by default, `herdr-botd` scaffold, this document. |
| **1** | Bot registry, idle-only idempotent delivery queue, herdr-core terminals, bot CLI. An MCP server is still open. |
| **2** | Bots sidebar, chat UI, and `@mention` rooms. |
| **3** | Per-bot long-term memory and skills (`SKILL.md`). |
| **4** | Background subagents and task delegation. |
| **5** | Schedule and event-driven routines. |
| **6** | External channels, Slack Socket Mode first, then other messengers. |

The desktop app does not start `herdr-botd` yet; `herdr-botd core ensure` does.
