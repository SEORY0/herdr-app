# Skills that come with the app

Each folder is a pack that a person switches on for a bot, or for all coding work: `pack.json` says what it is, and `skills/<name>/SKILL.md` are its skills in the [open format](https://agentskills.io). `build.rs` builds everything below the packs into `nightherd-botd`.

| Pack | From | License | Changed here |
| - | - | - | - |
| `everyday` | written for Nightherd | the app's own, Apache-2.0 | |
| `grok-build` | prompts of [xai-org/grok-build](https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8) at `2bdd1d6`: `goal_*.md` and `deep_research.rhai` | Apache-2.0, © 2023-2026 SpaceXAI | shortened and turned into skills for any agent; each file says so |
| `pstack` | [cursor/plugins](https://github.com/cursor/plugins/tree/48669ee2546d78385e7ef9373fa389050f03b910/pstack), folder `pstack`, version 0.15.51 at `48669ee` | MIT, © 2026 Lauren Tan | no file; `pack.json` and `nightherd.md` are ours |

Not taken from pstack, because it only makes sense in Cursor or needs programs of its own: the skills `setup-pstack`, `poteto-help`, `make-bot-ui` and `statechart`, the TypeScript in `poteto-mode/scripts`, `automations/`, `docs/`, and the pictures.

xAI publishes neither the skills of Grok Bot nor the ones bundled with Grok Build. Nothing here was taken from those programs.

## Changing something

- Files of others stay word for word as they are at the commit above, so that a newer version can be compared and copied over. What has to be different here goes into the pack's `nightherd.md`, which everybody is told to read first.
- `tests/library.rs` checks that every skill can be read, that the files a skill names are there, and that what is left out is named in `nightherd.md`.
- A new pack of somebody else's needs its license file beside `pack.json` and an entry in `licenses/inventory.json`.
