# Bot architecture

This repository is a fork of [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app). The fork adds Grok Bot-like capabilities while keeping the upstream desktop core small and rebase-friendly.

## Shape

Two layers stay separate:

1. **Built-in mods** in the Herdr window: bots sidebar, chat UI, `@mention` rooms, and other surfaces the person sees.
2. **`herdr-botd`**, a persistent Rust daemon in `crates/herdr-bot-daemon`. It owns the bot registry, later the idle-only delivery queue, routines, and external channel listeners.

The daemon is meant to run as a background process under herdr-core (`hc`). Closing the desktop window must not stop routines, room relays, or channel sockets. Phase 0 only scaffolds the binary, paths, and local IPC.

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

Each bot lives in:

```
$HERDR_BOT_HOME/<id>/
  bot.json
  SOUL.md
  MEMORY.md
  skills/
```

IPC is one JSON line each way, for example `{"op":"ping"}` or `{"op":"status"}`.

Keep the desktop app isolated the same way: `HERDR_APP_HOME=... herdr-app --help` talks without opening a window. Do not run a bare `herdr-app` against a home you also use for installed Herdr.

## Roadmap

| Phase | Goal |
| --- | --- |
| **0** | Fork baseline: updates and telemetry off by default, `herdr-botd` scaffold, this document. |
| **1** | Bot registry, idle-only idempotent delivery queue, bot CLI and MCP. |
| **2** | Bots sidebar, chat UI, and `@mention` rooms. |
| **3** | Per-bot long-term memory and skills (`SKILL.md`). |
| **4** | Background subagents and task delegation. |
| **5** | Schedule and event-driven routines. |
| **6** | External channels, Slack Socket Mode first, then other messengers. |

Phase 0 does not start `herdr-botd` from the desktop app or from `hc`. Later phases attach the daemon to a core session so it stays up with the terminals.
