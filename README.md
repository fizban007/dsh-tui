# dsh-tui

A small, freehand-shaped terminal UI for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) that attaches to whichever dsh profiles you point it at.

Design notes, architecture and the milestone record: [docs/foundation.md](docs/foundation.md) (**M0–M4 implemented**).

## Install

Requirements:

- **Node.js ≥ 24** (built and tested on Node 24/26).
- A working **`dsh`** on `PATH` (tested against `@deepseek-ai/dsh` 0.3.0-rc.4 and 0.3.0-rc.5), with `DSH_HOME` defaulting to `~/.dsh`.
- A dsh **profile** to attach to. Built-in targets: `dsh-tui` (default; `@deepseek-ai/dsh-base` plus the bundled progress-updates plugin), `flare`, `freehand`.

```sh
# from the private GitHub repo (npm 12+ requires --allow-git=root):
npm install -g --allow-git=root git+ssh://git@github.com/fizban007/dsh-tui.git
# or pinned to a release tag:
npm install -g --allow-git=root git+ssh://git@github.com/fizban007/dsh-tui.git#v0.3.1
dsh-tui setup --flare-url http://<host>:8001   # writes $DSH_HOME/profiles/{dsh-tui,flare}

# from a local checkout:
pnpm install && pnpm build && npm link
```

The binary installs as both `dsh-tui` and `dst`. The default target is `dsh-tui`; if `~/.dsh/profiles/dsh-tui` is missing the CLI says which profile is missing — pick another with `-p flare` / `--profile <name>`. `--profile` selects a configured target when the name matches one, otherwise it is an ad-hoc target for that dsh profile.

**Release tarball.** On the build machine `npm run pack:release` builds `dist/`, packs `release/dsh-tui-<version>.tgz` and verifies it (every file a profile needs is present; no firecrawl bundle, lockfile, `node_modules` or machine-local path leaked in). On the target machine:

```sh
npm install -g ./dsh-tui-0.3.1.tgz
dsh-tui setup --flare-url http://<host>:8001
```

**`dsh-tui setup`** writes portable profiles under `$DSH_HOME/profiles` (default `~/.dsh`): `dsh-tui` is `@deepseek-ai/dsh-base` plus the bundled progress-updates plugin — no firecrawl bundle — and `flare` is base + headless with the packaged `plugins/flare` plugins inserted by absolute path (no package install, no `node_modules` symlink). Options: `--flare-url <url>`, `--only <dsh-tui|flare>`, `--force` (replace an existing profile; a symlink is removed without touching its target), `--dsh-home <dir>`, `--json`. An existing profile is left untouched unless `--force` is given; the packaged copies under the package root are the source, so your dev checkout's `profiles/` are never read.

**`dsh-tui update`** upgrades dsh-tui itself: `dsh-tui update [--check] [--ref <tag|branch>] [--repo <url>] [--force] [--json]`. By default it picks the highest stable `vX.Y.Z` tag from `repository.url` in `package.json` (override with `--repo` or `DSH_TUI_UPDATE_REPO`), compares it with the running version and, when newer, updates: a linked git checkout fetches tags and fast-forwards `main` (refusing a dirty tree) before installing and building in place, while a global npm install clones the release into a temp dir, installs, builds, packs and installs the tarball globally (so npm's global `prefix` never redirects `devDependencies`). `--check` only reports what would happen, `--ref` pins a tag or branch, and `--force` reinstalls even when already on the latest version.

## Use

```sh
dsh-tui                           # TUI on the default target (dsh-tui)
dsh-tui --profile flare           # another built-in target
dsh-tui -p freehand               # short form
dsh-tui -p web                    # ad-hoc target for any dsh profile
dsh-tui -c                        # continue the most recent session in this directory
dsh-tui --resume <session-id>     # resume a specific session (replays its history)
dsh-tui --resume                  # open the resume picker on startup
dsh-tui probe [-p <name>]         # connect, report route/capabilities/overlay/diagnostics
dsh-tui raw [--yes] "hi"          # one prompt, print raw notifications
dsh-tui update --check            # is a newer dsh-tui release available?
dsh-tui update                    # upgrade dsh-tui in place (latest vX.Y.Z tag)
dsh-tui --version                 # print the version
```

Flags: `-p`/`--profile <name>`, `--provider`, `--model`, `--effort`, `--cwd <dir>`, `--dsh-home <dir>`, `--inline` (scrollback UI instead of fullscreen), `-c`/`--continue`, `--resume [id]`, `--stock` (stock SDK server instead of the bridge), `--json`, `--yes`, `--overlay`, `--help`, `-V`/`--version`.

Flare profile overrides: `--allow-unsafe` (`flare-agent.allowUnsafe`), `--no-agents-md` (`flare-agent.loadAgentsMd: false`), `--url <url>` (`llm-flare.baseURL`). Each is a per-row config override in the temporary overlay patch, so it wins over the profile and over your own `patches`; on a target without that row the override is dropped and reported as ignored in `/status`, `/diag` and `probe`.

Prompt history lives in `$XDG_STATE_HOME/dsh-tui/history-<target>.jsonl` (directory `0700`, file `0600`; an existing world-readable file is tightened on the next write). It is a convenience, never a requirement: an unwritable state dir leaves the session running with history in memory only — the prompt still goes out, with one warn-once notice. `dsh-tui raw` settles on child exit too, so a `dsh` that dies after acknowledging the query reports `dsh child exited`, closes the connection and exits 1 instead of hanging with the overlay temp dir behind.

## Sessions, `/fork` and `/rewind`

All targets share the dsh session store under `$DSH_HOME/sessions`, so a session can be left on one target and continued on another:

```sh
dsh-tui -p flare --cwd ~/src/project           # work, then /quit
dsh-tui -p freehand --cwd ~/src/project --resume <session-id>
```

- **Resume.** `--resume <id>` (or `--resume=<id>`) replays the whole session — full scrollback, no turn cap (the bridge's `session/history` is walked page by page, 5 000 events at a time; a page that cannot be fetched is noted as `N earlier events not replayed`) — and continues it. A resumed session shows the agent's live working directory (`session/working-directory/get`, header `cwd` only as fallback) and its own model selection (read back from the resumed agent; a slow `llm/model` answer for a replaced session or model is dropped).
- **Continue / picker.** `-c` continues the most recently *used* session in this directory (`session/list` ranks by a session's newest event, not creation time). Bare `--resume`, `/resume` and `/sessions` open the same searchable picker (titles, ids, ages, type to filter, current session marked; Enter only ever chooses a row the filter leaves visible). A session held live by another process fails to resume with an explicit error.
- **`/new`** starts a fresh session that keeps your model and effort: the selection is re-applied through `session/set-config` and read back, so the banner and `/status` show what the new session uses.
- **`/fork [name]`** (alias `/branch`) forks the current session into an independent child through the bridge's `session/fork`: the child inherits the log up to now and the parent's checkpoints, takes the optional name as its title, and the TUI continues in it while the original stays untouched. It refuses while a turn runs or when the profile has no `sessionData` service. The move leaves a dim transcript notice `Forked <child8> from <parent8>` and the footer flashes the child id — the replayed log and an inherited title look exactly like before.
- **Checkpoints.** Each completed turn records a rewind checkpoint (last 50 turns, plus a baseline when a session is opened/resumed); keying is by session, the working tree is snapshotted through a temporary index so your staged index is untouched, and the store (`$XDG_STATE_HOME/dsh-tui/checkpoints/<session>.json`, version 2, private `0700`/`0600`, written atomically behind a lock, with a `<session>.meta.json` sidecar for capture failures and cap drops) is worktree-isolated: a checkpoint names the work tree it was taken in, and a restore refuses one from another worktree. Snapshots and restores run at the repository root and never run repository-configured commands (`core.fsmonitor=false`, configured `filter.<driver>` nulled, lazy fetch off).
- **`/rewind [n]`** goes back `n` completed turns (bare `/rewind` = one): the conversation is cut at that turn's end through `session/fork` (`origin: 'rewind'`) and the working tree is put back to that turn's checkpoint tree (gitignored output left alone). The current tree is snapshotted first and recorded beside the pre-rewind turn, so nothing is forked or checked out if that snapshot cannot be taken or stored. Inside a git work tree a turn with no checkpoint refuses and names why (the directory is not a git work tree, its capture failed, it is older than the last 50 turns, or it predates this TUI session); outside one the rewind **adapts** to the conversation alone, because no checkpoint can exist there.
- **`/rewind 0`** restores the latest checkpoint's tree in place without touching the conversation — it undoes the last rewind, and a second `/rewind 0` swaps back; it never forks, so it needs no `session/fork`.
- **Rewind picker.** `Esc Esc` on an idle empty prompt opens the rewind picker: choose a turn, then whether the working tree comes back too; the chosen turn's prompt is put back in the input.

## Commands, keys and interface

Commands (also in the `/` menu and `/help`):

- **Conversation:** `/copy [n | code [n]]` (newest reply, the nth-newest, or the nth-newest fenced code block), `/thinking`
- **Session:** `/new`, `/resume`, `/sessions`, `/fork [name]` (alias `/branch`), `/rewind [n]`, `/status`, `/cwd` (alias `/cd`), `/preset`, `/quit` (alias `/exit`); `/new` also answers `/clear`
- **Model:** `/model`, `/effort`
- **Setup:** `/mouse`, `/diag`, `/help`
- **dsh native:** `/compact`, `/permission` (bare opens a preset picker), `/plan`, `/goal` — listed and completed only when the attached profile serves their host row, so `/plan` and `/goal` are hidden on the `flare` profile
- The `dsh-tui` (DST) profile adds `/todos`.

Keys:

- `Enter` send · `Alt+Enter` / `Ctrl+J` newline · `Tab` complete · `Esc` close a menu/picker
- `↑↓` history (inside a multi-line draft they move between its lines first) · `Ctrl+R` searchable prompt history (Enter fills the prompt for editing)
- `@` file mentions — ranked workspace menu: Tab/Enter inserts `@path `, `@dir/` drills down, Esc dismisses (`.git`, `node_modules` and build output skipped) · `!` shell command
- `Ctrl+A`/`Home`, `Ctrl+E`/`End` line start/end · `Ctrl+K` kill to end of line · `Ctrl+G` edit in `$EDITOR` · `Ctrl+V` paste an image
- `Ctrl+O` expand/collapse all tool output · `Alt+P` model picker · `Alt+↑`/`Alt+↓` jump between your turns
- `Ctrl+F` transcript search: Enter/`Ctrl+N`/`↓` next, `Ctrl+P`/`↑` previous, Esc closes; matches highlighted in place
- `Esc` cancel (a running `/btw` first, then the turn) / clear · `Esc Esc` on an idle empty prompt: rewind picker
- `PgUp`/`PgDn`/`Home`/`End` scroll · `Ctrl+L` redraw · `?` help on empty input
- `Ctrl+C` cancel / clear / quit · `Ctrl+D` quit when empty

Mouse:

- click thinking/tool blocks, a worker lane or a `/btw` lane to fold and expand; click the ` › ` arrow at a user prompt to hide or show that whole turn
- drag to select and copy (OSC 52) — a copy across a soft-wrapped row rejoins the line, and rail glyphs or search highlights are never copied; double/triple-click select word/line
- wheel scrolls, also while a modal is open (as do PgUp/PgDn/Home/End); menus, pickers and the `@` popup are clickable, and a picker's window follows the terminal height
- in fullscreen the two rightmost columns are a **timeline rail**: one tick per turn, the turn you are reading bright, `▴`/`▾` chevrons at the ends — clicking a tick or chevron jumps to that turn
- `/mouse` releases the mouse to the terminal

`/status` shows model, target/profile, version, context/tokens, session, cwd, permission preset, capabilities and warnings. `/diag` prints the full diagnostics block: server version, target, route, overlay disabled/inserted/overridden rows and ignored overrides, bridge methods, and recent child stderr. Child stderr is redacted once, where it is collected, against the environment the child actually gets (inherited env plus the target's `env`) plus common token shapes (`sk-…`, `Authorization: Bearer …`) and URL userinfo; `/diag`, `probe`, `raw` and startup errors all read those redacted lines. A `--url` with embedded credentials (`scheme://user:pass@host`) is rejected rather than written into the overlay patch.

Interface highlights:

- **Fullscreen by default** (alternate screen, scrollable transcript, transcript dumped to scrollback on exit) or `--inline`, where Ink's `<Static>` receives only rows that can no longer change and everything still moving (streaming reply text, a running tool group, a worker lane, an unsettled `/btw` card) is painted in the live region above the activity line. The palette is freehand's: wordmark banner, `›` user turns, ` ├─ `/` │`/`╰─ ✓ Worked for …` threads, ` ◇ Thinking...` folded reasoning, ` ❯ ` command menu, paged shortcut grid, pickers, folded tool summaries, shaded diffs.
- **Markdown** is full CommonMark/GFM (headings, lists, task lists, quotes, tables, links, images, code blocks), aligned and width-wrapped; a table too wide for its columns re-renders as a vertical `Header: value` list, and replies render as markdown while still streaming. Every emitted row is one screen row.
- **Footer:** ` DSH  / <target> ` badge, model `· effort`, repo name, braille `Working… Ns · Esc abort`, telemetry (`tok/s`, `context pct%` — warn at 80%, error at 95% — and cache `hit %`).
- **Approvals and questions:** tool approval and `ask_user_question` modals (single/multi-select, typed answers, sequential questions, Esc dismiss). Approval requests carry session and call id, queue behind the one on screen, settle once; **Allow for session** answers only the request the modal was showing. Flare worker approvals add **Allow for session** (`flare/allow-session`), and `/permission danger-full-access` auto-allows flagged flare actions. A read-only worker action (out-of-repo `read`) never prompts — only shell commands and out-of-repo writes are screened (`flare-agent.screenReadOnly: true` opts back in).
- **Busy steering and `/btw`:** submitting while a turn runs steers it at the next step boundary (`session/steer`; stock servers fall back to a queued follow-up). `/btw <question>` runs a read-only side question off the live trunk continuation as its own card with live steps; `Esc` cancels it first (`flare/btw-cancel`), leaving the main turn alone.
- **Flare worker lanes:** each parallel `scout`/`audit`/`modify` call is its own lane rolling **one line per tool call** (last 3, 10 when expanded) in the main-thread tool-call format, in a fixed-height window so the viewport never jumps; the activity line shows the worker's live thinking instead of repeating the lane. Completed lanes expand to the summary, `Pins`, image-pin notices, diffs and any merge conflicts. `/btw` cards print their body in the normal colour behind a `│` gutter.
- **Live previews:** the flare adapter emits draft text/reasoning before official chunks, so main-thread text, the activity title and tok/s are live; loop-guard retries restart the draft cleanly.
- **Diagnostics and hardening:** child-exit and protocol-warning notices, bridge protocol-version check, bounded shutdown, temp overlay cleanup, terminal/signal cleanup.
- **Agent status:** OSC 7501 Program Status reports (`app=dsh-tui`): `idle`, `working`, `blocked` (permission/question modal), `done`/`error`/`idle` at turn end, `state=clear` on quit. `DSH_TUI_PROGRAM_STATUS=0` disables them.
- **Agent presets:** `/preset` picks the preset for a blank session (fixed once the first turn starts; `/new` to choose another) and `/status` shows it. Profiles that define presets keep their own roster and default; profiles with no presets offer nothing there. Progress-update prompt blocks belong to the profile's plugins, not the overlay.
- **Compaction:** context compaction surfaces a dim `Context compacted · earlier turns summarized for the model` notice, live and on replay; the generated checkpoint message stays hidden.
- **Long transcripts stay interactive:** rendering is memoised per mount (clock-only ticks reuse the whole render; an append re-renders only from the last completed turn on), so a 2 000-turn transcript costs ~1.3 ms per frame instead of ~50 ms.

## Targets and config

Built-in targets map a name to a dsh profile: `dsh-tui` (default), `flare`, `freehand`. User config at `~/.config/dsh-tui/config.toml` (`$XDG_CONFIG_HOME` respected) extends or overrides them; `-p`/`--profile <name>` picks a configured target by name, and an unconfigured name is an ad-hoc target for that dsh profile.

```toml
[targets.flare]
profile = "flare"            # dsh profile under $DSH_HOME/profiles (defaults to target name)
dshHome = "~/.dsh"           # optional; default $DSH_HOME or ~/.dsh
cwd = "~/src/project"        # optional; must exist
provider = "flare"           # optional; overrides the profile's agent-default-model row
model = "local-model"
effort = "high"
patches = ["~/patches/extra.yml"]   # optional extra --patch overlays; files must exist (applied before dsh-tui's own overlay)

[targets.flare.env]          # optional extra child environment
SOME_FLAG = "1"

[targets.work]
profile = "freehand"
cwd = "~/work"
```

Precedence: CLI flags > `[targets.<name>]` > the profile's `agent-default-model` > built-in defaults. Unknown keys, wrong types, non-existent `cwd`/`patches` and missing profiles produce actionable errors; profiles are never modified on disk.

## Bundled Flare provider and profiles

- `plugins/flare/` — the Flare plugins (`index.js`, `agent.js`, `compaction.js`): the continuation-gRPC provider, flare-code prompt and scout/audit/modify workers, safety screening, loop guards, and 85% context-anchor compaction. `pnpm run test:flare` runs their unit tests.
- `profiles/flare/` — the `flare` profile template (`cordis.patch.yml`, `cordis.yml`): mounts the Flare plugins by absolute path (done by `dsh-tui setup`) and disables the dsh prompt/tool contributors flare-code replaces.
- `profiles/dsh-tui/` — the `dsh-tui` profile config plus its `plugins/progress-updates.mjs` (Freehand's `## Progress updates` block as a `dsh-tui:progress` prompt section).
- `docs/flare-parity.md` — tracker for remaining behaviour/UX differences from flare-code.

`dsh-tui setup` is the supported way to install them; for local plugin development you can link the checkout instead:

```sh
dsh-tui setup                                              # writes $DSH_HOME/profiles/{dsh-tui,flare}
ln -s "$PWD/profiles/dsh-tui" ~/.dsh/profiles/dsh-tui     # or link the dev checkout
```

The dev checkout's `profiles/dsh-tui` keeps its own `package.json`/lockfile for local plugin development; `node_modules/` and `.plugin-manager/` are runtime state. Machine-local absolute paths in `cordis.patch.yml` (endpoint, HMR roots, plugin paths) need updating if the checkout moves. The npm tarball carries `plugins/flare` and `profiles` alongside `dist`.

Environment variables:

- `DSH_HOME` — dsh home / session store (default `~/.dsh`)
- `DSH_TUI_DSH_BIN` — alternate `dsh` executable (default `dsh`)
- `DSH_TUI_DSH_ROOT` — override the dsh installation the bridge bundle resolves from (normally derived from the running `dsh`)
- `DSH_TUI_DEBUG_LAYOUT` — dev/test: write the rendered fullscreen layout as JSON after each render
- `DSH_TUI_WORKER_TRACE` — dev/test: append every raw `dsh-tui/worker-progress` notification verbatim as NDJSON to this file path; off unless set
- `DSH_TUI_PROGRAM_STATUS` — set to `0` to disable OSC 7501 status reports to the terminal

## Architecture and profile extensions

- **Attachment.** For a run, `dsh-tui` writes a temporary `--patch` overlay that disables the profile's app runner rows (keeping startup providers other rows inject), disables an empty `agent-preset-registry` when the profile defines no presets, and inserts the SDK startup provider plus the bridge plugin by `file://` URL (or the stock SDK server with `--stock`). The profile itself is never modified.
- **Overlay precedence.** The overlay is passed to `dsh` **last**, so its entries win over the profile and over your own `patches`. Row config overrides are written only for rows the composed profile has (the rest are reported as ignored) and re-emit the row's whole config, since a dsh row patch replaces it. Profile inspection (`--dump-config`) passes your target `patches` in launch order.
- **Bridge verbs.** Beyond the stock SDK server the bridge adds `session/cancel`, `session/close`, `session/steer`, `session/list`, `session/set-config`, `session/history` (paged), `session/fork`, `llm/catalog`, `llm/model`, `permission/catalog`, `preset/list`, `preset/select`, `flare/allow-session`, `flare/btw`, `flare/btw-cancel`, and the notifications `dsh-tui/stream` (live token deltas), `dsh-tui/worker-progress`, `dsh-tui/trunk-progress` and `dsh-tui/subagent-progress`.
- **Capability gating.** Each verb and stream is advertised only when the attached profile mounts the service it needs (`session/fork` → `sessionData`, `permission/catalog` → `permissionPresets`, `preset/*` → `agentPresets`, `flare/*` and its streams → `flare`, `subagent-progress` → `subagents`); an unadvertised verb still answers with its own "needs the … service in this profile" error. Stock-server mode degrades explicitly.
- **Profile extensions.** The core is provider-agnostic: `src/ui/`, `src/core/` and the shared bridge verbs know nothing about Flare's tool names, `/btw`, worker lanes or `flare/*` methods. Everything a profile adds lives in `src/profiles/<id>/` behind `ProfileExtension` (`src/profiles/types.ts`):
  - `src/profiles/flare/` — worker-result parsing, worker lanes, `/btw`, `worker-progress`/`trunk-progress` handling, `flareProfile`;
  - `src/profiles/dst/` — the DSH-base profile: `/todos`, plan mode, goal, todo checklist, subagent lanes, footer badges, DSH-base/custom-web tool summaries;
  - `src/profiles/resolve.ts` picks a profile capability-first (Flare when a `flare/*` method or an enabled `flare-agent`/`llm-flare` row is present, DST otherwise), and the renderer, activity line, command dispatch, approval modal and timers all consult it.

More detail — overlay rules, the bridge verb table, the profile seam and every design decision — is in [docs/foundation.md](docs/foundation.md).

## Development

```sh
pnpm install
pnpm typecheck                  # TS (tsconfig.json) and plugins/flare with checkJs (tsconfig.flare.json)
pnpm test                       # vitest
pnpm run test:flare             # node --test plugins/flare/tests/*.test.mjs
pnpm build                      # compiles the CLI and bundles the bridge (dist/)
node scripts/ci-smoke.mjs       # real-dsh smoke: fresh DSH_HOME + shipped headless profile (bridge + stock)
npm run pack:release            # build dist/, pack and verify release/dsh-tui-<version>.tgz
```

CI runs typecheck, tests, the flare suite, build, the real-dsh smoke and an `npm pack --dry-run` against `@deepseek-ai/dsh` 0.3.0-rc.4 and 0.3.0-rc.5.
