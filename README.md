# dsh-tui

A small, freehand-shaped terminal UI for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) that attaches to whichever dsh profiles you point it at.

The foundation plan and milestone record are in [docs/foundation.md](docs/foundation.md). **M0–M4 are implemented.**

## Install

Requirements:

- **Node.js ≥ 24** (built and tested on Node 24/26).
- A working **`dsh`** installation on `PATH` (tested against `@deepseek-ai/dsh` 0.3.0-rc.4 and 0.3.0-rc.5), with `DSH_HOME` defaulting to `~/.dsh`.
- A dsh **profile** to attach to. Built-in targets: `dsh-tui` (default; base plus the `custom-web-plugin` search/fetch bundle), `flare`, `freehand`.

```sh
npm install -g dsh-tui          # from npm (or: pnpm add -g dsh-tui)
# from a checkout:
pnpm install && pnpm build && npm link
```

The default target is `dsh-tui`. If `~/.dsh/profiles/dsh-tui` does not exist, `dsh-tui` reports which profile is missing; pick another with `-p flare` / `--profile <name>`. `--profile` (short `-p`) selects a configured target when its name matches one, otherwise it is an ad-hoc target for that dsh profile.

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
dsh-tui --version                 # print the version
```

Flags: `-p`/`--profile <name>`, `--provider`, `--model`, `--effort`, `--cwd <dir>`, `--dsh-home <dir>`, `--inline` (scrollback UI instead of fullscreen), `-c`/`--continue`, `--resume [id]`, `--stock` (stock SDK server instead of the bridge), `--json`, `--yes`, `--overlay`, `--help`, `-V`/`--version`.

Flare profile overrides: `--allow-unsafe` (auto-approve flagged actions, `flare-agent.allowUnsafe`), `--no-agents-md` (skip repository `AGENTS.md` in the prompt, `flare-agent.loadAgentsMd: false`), `--progress-updates` (keep flare-agent's `## Progress updates` block, which the `flare` profile turns off for exact flare-code prompt parity), `--url <url>` (flare server endpoint, `llm-flare.baseURL`). Each one is written into the temporary overlay patch as a per-row config override, so it wins over the profile and over your own `patches`; on a target whose profile has no such row the override is dropped and reported as ignored in `/status`, `/diag` and `probe` instead of writing a stray row.

Prompt history lives in `$XDG_STATE_HOME/dsh-tui/history-<target>.jsonl` with a private `0700` directory and `0600` file (an existing world-readable file is tightened on the next write). It is a convenience, never a requirement: a state dir that cannot be written leaves the session running with history in memory only — the prompt still goes out, with a single warn-once notice in the transcript. `dsh-tui raw` settles on child exit too, so a `dsh` that dies after acknowledging the query reports `dsh child exited`, closes the connection and exits 1 instead of hanging with the overlay temp dir left on disk.

### Sessions and cross-target resume

Each completed turn also records a rewind checkpoint (`$XDG_STATE_HOME/dsh-tui/checkpoints/<session>.json`, private `0700`/`0600`, last 50 turns): the git tree of the working directory at that turn boundary — taken through a temporary index seeded from your own index, so your staged index is untouched and a tracked file that matches `.gitignore` is still part of the snapshot (the seed clears that index's stat cache, so `git add -A` re-hashes every tracked path instead of trusting a same-size, same-mtime entry) — plus the turn's event seq when the bridge reports one. Turns are counted by every `turn/end` (live, on resume, and in the log walk that finds a fork point), so an empty aborted turn cannot shift a boundary. `dsh-tui` uses these for `/rewind [n]`: bare `/rewind` goes back one turn (`/rewind 3` three turns), and `/rewind 0` puts the working tree back without touching the conversation — it restores the latest checkpoint's tree, which is the state a rewind displaced when there was one (so `/rewind 0` undoes the last rewind, in the child that continued it or after resuming the session it was taken from). The current working tree is snapshotted first and the rewind is refused outright — nothing forked, nothing checked out — when that snapshot fails (`could not snapshot the working tree: <error>`); the snapshot is recorded *beside* the pre-rewind turn's checkpoint rather than replacing it, so the state you rewind from stays recoverable and that turn keeps its own tree and fork point — and the recording itself has to succeed: a snapshot that cannot be stored is no recovery point either, so the rewind refuses there too, still before anything forks (`could not record the pre-rewind state: <error>`). The conversation is cut through the bridge's `session/fork` at that turn's end, the working tree is put back to the checkpoint's git tree (through a temporary index — your staged index stays untouched, and gitignored output is left alone; both the snapshot and the restore run at the repository root, so a session sitting in a subdirectory still covers the whole repository, and a file the target turn's own `.gitignore` ignored survives the restore's removals — the ignore check runs with `--no-index`, so the target's ignore rules decide and a path force-added afterwards is still skipped; a tree's path listing gets a 256 MiB cap and reports an overflow instead of claiming the tree is not in the repository, a pre-rewind tree that cannot be listed refuses the restore outright rather than skipping the removals and reporting success, and a `git check-ignore` that cannot answer deletes nothing *and* reports the reason instead of a clean restore; an ignored file the checkout itself would overwrite or delete — a target path ignored today whose on-disk content differs from the tree, or an ignored file inside a directory the tree replaces with a file — is never lost silently: the restore refuses before anything is written, naming it (`refusing to restore: the target tree would overwrite or delete N ignored file(s) whose current content is in no checkpoint (…)`); neither the snapshot nor the restore runs a repository-configured command — every git call sets `core.fsmonitor=false` and nulls each configured `filter.<driver>` clean/smudge/process (with `required=false`), passed as `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` rather than `-c` so a driver named `a=b` cannot slip past, while the git env drops `GIT_CONFIG*` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` and sets `GIT_NO_LAZY_FETCH=1` so a partial clone cannot fetch during a restore), and the forked child is resumed with the checkpoints at or before that boundary so you can keep rewinding. Opening or resuming a session also records a **baseline** checkpoint for the turns it already has: the working tree as it stands at that moment is the boundary before the next turn, so `/rewind 1` works after one more turn on a resumed session (it restores what the tree looked like when you opened it) — and a baseline never replaces a turn that already has a checkpoint. Turns that happened before this TUI session started can't be snapshotted retroactively, and `/rewind` names the reason that actually applies: `rewind needs the working directory to be a git work tree: <cwd> is not one` when the directory is not a repository at all; `no checkpoint for turn N — its capture failed: <error>` when that turn's capture failed (the failure is recorded in memory and in a `<session>.meta.json` sidecar beside the store, and cleared once the turn is captured); `no checkpoint for turn N — it is older than the last 50 turns, which are the ones kept` when the 50-turn cap dropped it; or `no checkpoint for turn N — checkpoints are recorded from when this TUI session opened, so earlier turns cannot be rewound to` when it is a repository but that turn predates the TUI. The store is written atomically and serialised — a lock file beside it, a temporary file renamed over it — so two writers cannot wipe each other's entries, and an unreadable store is kept as `<session>.json.bak` instead of being overwritten. A capture runs in the background and is cancelled when the TUI closes or the session is replaced (`/new`, a resume, a fork, a rewind, a child exit): the `git` child that is running is killed and the turn is recorded as `the capture was aborted before it finished`. A capture that fails is shown once as a `checkpoint not recorded for turn N: <error>` warn notice, so a turn with no rewind point is visible rather than silent — and every `<error>` built from git output is a single line (first non-empty stderr line, whitespace collapsed, capped at 200 characters), so a multi-line git failure never turns a notice or a `/rewind` refusal into a blob. Both `/rewind n` and `/rewind 0` wait for the session's in-flight capture before choosing a checkpoint, so a capture still running when you rewind lands before the restore instead of recording the restored files as that turn's checkpoint. A `/fork` carries the parent's checkpoints into the child (its log is the parent's up to the fork, so the turn numbers name the same boundaries), which is what lets `/rewind` work in a fresh fork; `/rewind 0` needs no `session/fork` capability at all — it never forks, so the capability is only required for `/fork` and `/rewind n`. Capturing a checkpoint is best-effort either way.

All targets share the dsh session store under `$DSH_HOME/sessions`, so a session can be left and continued from another target:

```sh
dsh-tui -p flare --cwd ~/src/project           # work, then /quit
dsh-tui -p freehand --cwd ~/src/project --resume <session-id>
```

`--resume <id>` (or `--resume=<id>`) replays the whole session — the full scrollback, no turn cap (the bridge's `session/history` is walked page by page, 5 000 events at a time, so the title and preset chosen at the very start of a long session are replayed too; a page that cannot be fetched is noted as `N earlier events not replayed`) — and continues it; `-c` continues the most recently *used* session in the current directory (`session/list` ranks by the time of a session's newest event before applying its limit, not by creation time); bare `--resume`, `/resume` and `/sessions` all open the same searchable picker (titles, ids, ages, type to filter, the current session marked, and Enter only ever chooses a row the filter leaves visible — a filter that matches nothing has no selection at all rather than falling back to the first hidden row). A session held live by another process fails to resume with an explicit error. A resumed session shows the agent's live working directory (`session/working-directory/get`), falling back to the session header's `cwd` only when that service is absent, and its own model selection — read back from the resumed agent through a read-only `session/set-config` call, falling back to the connection route when the bridge cannot report it, with a stale context window cleared; a slow `llm/model` answer for a session or model that has since been replaced is dropped instead of overwriting the current window.

`/new` starts a fresh session that keeps your model and effort: the selection is re-applied to the new agent through `session/set-config` and read back, so the banner and `/status` show what the new session is actually using (a selection the user never changed is not re-applied, and a refused re-apply falls back to the connection route, refreshed context window included).

### Commands and keys

Typed commands (also listed by `/` menu and `/help`):

- **Conversation:** `/copy`, `/thinking`
- **Session:** `/new`, `/resume` and `/sessions` (both open the searchable session picker), `/fork [name]` (alias `/branch`; saves an independent forked session at the current point and continues in it), `/rewind [n]` (go back `n` turns — default one — restoring the conversation and the working tree from that turn's checkpoint; `/rewind 0` restores the latest checkpoint's working tree in place, which undoes the last rewind), `/status`, `/cwd` (alias `/cd`), `/preset`, `/quit`
- **Model:** `/model`, `/effort`
- **Setup:** `/mouse`, `/diag`, `/help`
- **dsh native:** `/compact`, `/permission` (bare opens a preset picker; `/permission <preset>` switches), `/plan`, `/goal` — each is listed in the `/` menu, `/help` and completion only when the attached profile serves its host row, so `/plan` and `/goal` are hidden on the `flare` profile (which disables plan-mode and command-goal)

Keys: `Enter` send, `Alt+Enter`/`Ctrl+J` newline, `↑↓` history, `Ctrl+O` expand/collapse all tool output, `Alt+P` model picker, `Esc` cancel (a running `/btw` first, then the turn)/clear, `Ctrl+C` cancel/clear/quit, `Ctrl+D` quit (when input is empty), `Ctrl+K` kill to end of line, `PgUp`/`PgDn`/`Home`/`End` scroll, `?` help on empty input. Mouse: click thinking/tool blocks to fold or expand, click the ` › ` arrow at the start of a user prompt to hide or show that whole agent turn, drag to select and copy (OSC 52), double/triple-click word/line, wheel scroll (also while an approval prompt is open — PgUp/PgDn/Home/End scroll during any modal); `/mouse` releases the mouse to the terminal.

`/status` shows the model, target/profile, version, context/tokens, session, cwd, permission preset, capabilities and warnings; `/diag` prints the full diagnostics block (server version, target, route, overlay disabled/inserted/overridden rows and any ignored overrides, bridge methods, recent child stderr with credentials redacted). Child stderr is redacted once, where it is collected (`connect()`), against the environment the child actually gets — the inherited process env plus the target's own `env` — plus common token shapes (`sk-…`, `Authorization: Bearer …`) and URL userinfo; `/diag`, `probe`, `raw` and startup errors all read those redacted lines. A `--url` with embedded credentials (`scheme://user:pass@host`) is rejected rather than written into the overlay patch.

## Targets and config

Built-in targets map a name to a dsh profile: `dsh-tui` (default), `flare`, `freehand`. User config at `~/.config/dsh-tui/config.toml` (`$XDG_CONFIG_HOME` respected) extends or overrides them. `-p`/`--profile <name>` picks a configured target by name; an unconfigured name is treated as an ad-hoc target for that dsh profile:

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

Precedence: CLI flags > `[targets.<name>]` > the profile's `agent-default-model` > built-in defaults. Unknown target keys, wrong value types, non-existent `cwd`/`patches`, and missing profiles produce actionable errors; profiles are never modified on disk.

## Bundled flare provider and profiles

The repo also carries the pieces the flare target needs, alongside the TUI:

- `packages/flare/` — `dsh-flare`: the Flare continuation-gRPC provider,
  flare-code prompt and scout/audit/modify workers, safety screening, loop
  guards, and 85% context-anchor compaction. It is a workspace package, so a
  root `pnpm install` installs its dependencies and `pnpm run test:flare` runs
  its unit tests.
- `profiles/flare/` — the `flare` profile config (`cordis.patch.yml`,
  `package.json`, `cordis.yml`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`) that
  mounts `dsh-flare` and disables the DSH prompt/tool contributors
  flare-code replaces.
- `profiles/dsh-tui/` — the `dsh-tui` profile config plus its
  `plugins/progress-updates.mjs` (Freehand's `## Progress updates` block as a
  `dsh-tui:progress` prompt section).
- `docs/flare-parity.md` — tracker for remaining behavior/UX differences from
  flare-code.

These profile directories are the source configs and are linked into dsh's
profile directory rather than copied:

```sh
ln -s "$PWD/profiles/flare" ~/.dsh/profiles/flare
ln -s "$PWD/profiles/dsh-tui" ~/.dsh/profiles/dsh-tui
(cd profiles/flare && pnpm install)
(cd profiles/dsh-tui && pnpm install)
```

The profile lockfiles are tracked; `node_modules/` and `.plugin-manager/` are
runtime state. Machine-local absolute paths in the profile `package.json`,
`cordis.patch.yml` (endpoint, HMR roots, progress plugin), and linked package
dependencies need updating if the checkout moves. The npm tarball carries
`packages/flare` and `profiles` alongside `dist`.

Environment variables:

- `DSH_HOME` — dsh home / session store (default `~/.dsh`)
- `DSH_TUI_DSH_BIN` — alternate `dsh` executable (default `dsh`)
- `DSH_TUI_DSH_ROOT` — override the dsh installation the bridge bundle resolves from (normally derived from the running `dsh`)
- `DSH_TUI_DEBUG_LAYOUT` — dev/test: write the rendered fullscreen layout as JSON after each render
- `DSH_TUI_WORKER_TRACE` — dev/test: append every raw `dsh-tui/worker-progress` notification verbatim (phase, round, tool, text, callId, kind — nothing filtered) as NDJSON to this file path; off unless set
- `DSH_TUI_PROGRAM_STATUS` — set to `0` to disable OSC 7501 status reports to the terminal

## Features

- target config and validation, profile inspection via `--dump-config`, launch-time overlay generation (no profile edits), the bridge plugin, and a JSON-RPC client;
- bridge extensions beyond the stock SDK server: `session/cancel`, `session/close`, `session/steer`, `session/list` (titles/previews/updatedAt, ranked by last activity, with an unchanged log's detail reused from a cache keyed by its snapshot revision/size), `session/set-config`, `session/history` (paged: a window of the log plus `total`, walking older pages with `before: nextCursor`; the jsonl store reports no event count, so the log is read whole once per walk and kept in a bounded bridge cache, older pages slicing it), `session/fork` (fork a stored session at an inclusive event index into a seeded child, optionally titled, with the child's write handle released for a resume and the parent's read snapshot released when the backend offers a hook; `src/bridge/fork.ts` — advertised only when the profile mounts the `sessionData` service it needs, so `/fork` and `/rewind` refuse up front on a profile without it), `llm/catalog`, `llm/model`, `permission/catalog`, `preset/list`, `preset/select`, `flare/allow-session`, `flare/btw`, `flare/btw-cancel`, plus live token deltas (`dsh-tui/stream`, tapped from `llm/stream`), flare worker progress (`dsh-tui/worker-progress`), and live main-thread draft previews (`dsh-tui/trunk-progress`). Every verb and stream is advertised only when the attached profile mounts the service it needs — `session/fork` needs `sessionData`, `permission/catalog` needs `permissionPresets`, `preset/list`/`preset/select` need `agentPresets`, and the three `flare/*` verbs plus the `worker-progress`/`trunk-progress` streams need `flare` (`dsh-flare`) — so a plain DSH profile advertises neither the Flare commands nor the Flare streams, `/preset` is hidden, and an unadvertised verb still answers with its own "needs the … service in this profile" error rather than a silent no-op. The Flare verbs and their progress subscriptions live in `src/bridge/flare.ts`; stock-server mode degrades explicitly;
- agent presets: `/preset` picks the preset for a blank session (fixed once the first turn starts; `/new` to choose another) and `/status` shows it. Profiles that define presets (e.g. `web`) keep their own roster and default; profiles with no presets have the empty registry disabled by the overlay and offer nothing in `/preset`. Progress updates are owned by profile plugins (the `dsh-tui` profile's `progress-updates` plugin; `dsh-flare`'s built-in `## Progress updates` block, which the `flare` profile turns off with `flare-agent.progressUpdates: false` for exact flare-code prompt parity) rather than the launcher;
- freehand's interface, ported verbatim: **fullscreen by default** (alternate screen, scrollable transcript viewport, transcript dumped to scrollback on exit) or `--inline`; its palette, dsh wordmark welcome banner with the active target, banded `›` user turns, ` ├─ ` / ` │` / `╰─ ✓ Worked for …` thread, ` ◇ Thinking...` folded reasoning, activity line, ` ❯ ` menu, paged shortcut grid, pickers, folded tool/command summaries, shaded diffs, aligned/wrapped GFM Markdown tables — in `--inline` mode the `<Static>` scrollback receives only rows that can no longer change, while everything still moving is painted in the live region above the activity line: the reply text streaming (`live.text`, or the trunk draft), a running tool call (with its whole group), a worker lane and a `/btw` card that has not settled, so a retry, a tool completing or a card finishing replaces its running form instead of printing it twice;
- flare-code-style footer: ` DSH  / <target> ` badge, model + `· effort`, repo name, braille `Working… Ns · Esc abort`, and telemetry (`tok/s` over the active model step and held at the last step's rate during tool waits, `context pct% prompt/window` counting `inputTokens + cacheReadTokens`, cache `hit %`);
- pi-style mouse: click to fold/expand thinking, tools and shell groups, drag selection with copy-on-release, word/line multi-click, wheel scroll, picker/menu clicks, `/mouse` toggle;
- sessions: replay on resume (full scrollback, injected reminders filtered; only an event fetch the bridge itself slices is noted), titles, `/cwd`, one searchable picker behind `/resume`, `/sessions` and bare `--resume`, `-c`, `--resume [id]`, cross-target continuation via the shared session store; `/fork [name]` (alias `/branch`) forks the current session into an independent child through the bridge's `session/fork` — the child inherits the log up to now and the parent's checkpoints (so `/rewind` works right away in the fork), takes the optional name as its title, and is resumed so you keep working in the fork while the original stays untouched — the move leaves a dim transcript notice `Forked <child> from <parent>` (short ids, plus the title only when the fork set one) and the footer flashes the child id, because the replayed log and an inherited title look exactly like before; it refuses while a turn is running and when the bridge has no `sessionData` service; `/rewind [n]` goes back `n` completed turns (default one): the current tree is snapshotted first — and the rewind is refused before anything moves if that snapshot fails — the conversation is cut at that turn's end through `session/fork` (`origin: 'rewind'`), the working tree is put back to that turn's checkpoint tree through a temporary index (your staged index untouched; files created later are removed, gitignored output left alone) and the forked child is resumed with the earlier checkpoints, while the session you left stays on disk (its checkpoint keeps its own tree and fork point, with the pre-rewind tree recorded beside them); the footer flash reads `Rewound N turn(s) to <child8> · <title>` (the child id first, the inherited title after it, omitted when there is none) and, like every rewind flash, appends ` (working tree not restored)` when the conversation was cut and only the tree restore failed; `/rewind 0` restores the latest checkpoint's tree in place without touching the conversation — undoing the last rewind — recording its own snapshot as that entry's rewind state first, so hand-made files and uncommitted edits it displaces stay recoverable and a second `/rewind 0` swaps back to them (a snapshot it cannot record refuses the restore outright), with the flash `Restored the latest checkpoint in <session8>` plus the same ` (working tree not restored)` suffix on a failed restore — open or resume a session and a baseline checkpoint is recorded for the turns it already has, so `/rewind 1` works after one more turn even on a resumed session; too few turns, no `session/fork` (for `/rewind n`; `/rewind 0` never forks and needs none), or a running turn each refuse with a clear message, and a missing checkpoint names its reason (the working directory is not a git work tree, or the turn happened before this TUI session opened, since checkpoints are only recorded from then on), and a rewind whose tree could not be restored still resumes the child and says so;
- modals: tool approvals and `ask_user_question` (single/multi-select, typed answers, sequential questions, Esc dismiss) — approval requests carry their session and call id, queue behind the one on screen, settle exactly once, and **Allow for session** answers only the request the modal was showing; a request for another session, a new session, a resume, a child exit or a close settles queued approvals as `cancelled` instead of stranding their workers; `/btw` runs off-thread and works while a turn is busy; flare worker approvals add **Allow for session** (via `flare/allow-session`, remembered until the session ends), while `/permission danger-full-access` (`approval: never`) auto-allows flagged flare actions instead of letting DSH reject them before the modal; a read-only worker action (an out-of-repo `read`) never prompts at all — only shell commands and out-of-repo writes are screened (`flare-agent.screenReadOnly: true` opts back in, which is flare-code's behaviour); native `/permission` preset picker and `/plan`/`/goal`/`/compact` result rendering;
- context compaction surfaces a dim `Context compacted · earlier turns summarized for the model` notice in live sessions and when replaying a compacted session; the generated checkpoint user message stays hidden;
- busy steering and `/btw`: submitting while a turn is running steers it at the next step boundary through `session/steer` (stock servers fall back to DSH's queued follow-up), and `/btw <question>` runs a read-only side-question flare scout off the live trunk continuation without touching main history or the repository, shown as its own transcript card with live steps — the whole card body prints in the terminal's normal colour behind its own `│` gutter (only the `running`/`done` meta stays dim, so it no longer reads like a thinking trace); the input placeholder reflects steering and `/btw` while busy; `Esc` cancels a running `/btw` first (`flare/btw-cancel` aborts the worker flare-side; the card reads `cancelling` until the bridge acknowledges a cancelled run, then `cancelled`, and a failed or zero-effect cancel leaves it `running` so the answer still lands), leaving the main turn alone until the next `Esc`;
- flare profile worker lanes: each parallel `scout`/`audit`/`modify` call renders as its own lane that rolls one line per tool call — the last three calls in arrival order (ten when expanded) — with the round and the newest call on the header rather than as a rolling `round N` row of its own; those rows are a fixed-height window padded with empty gutter rows, so a running lane keeps the same height as calls arrive and the viewport never jumps — no model prose and no shell output ever takes a row: each call renders on a single line in the main-thread tool-call format (` ├─ ` branch arm plus the same `headerSpans` the main thread uses: bold tool name with its argument summary, and a `$ ` command line for the worker's `shell` tool), clamped to the terminal width so it can never wrap, while round counters, throttled shell output and loop-guard nudges stay out of the window; the activity line above the input shows the worker's live thinking instead of repeating the lane — throttled `reasoning` deltas are coalesced in place and labelled with the model's `**Title**` line or the first line of its reasoning, falling back to the newest tool call when nothing is streaming; clicking a lane folds the rolling view down to that header line and clicking again reopens it (Ctrl+O folds or expands every lane), and a folded failure summary shows the worker's own error; completed lanes expand to the worker summary, verbatim `Pins`, image-pin notices, and colored unified diffs, and treat `success: false` worker output as a failure; `/btw` cards show their own live steps and shell output; flare safety approvals are labelled as worker shell/file operations and show the screened command or path (carried in the approval reason by `dsh-flare`);
- live main-thread previews: the flare adapter emits draft text/reasoning on `dsh-tui/trunk-progress` before official chunks arrive; the TUI shows draft text live, uses draft reasoning for the activity title, and computes live tok/s from the draft rate, replacing it cleanly when official chunks arrive or a loop-guard attempt restarts;
- diagnostics and hardening: `/status` + `/diag`, child-exit and protocol-warning notices, bridge protocol-version check, bounded shutdown, temp overlay cleanup, terminal/signal cleanup, credential redaction at the single stderr-collection boundary (the exact environment the child is spawned with — `dshProcessEnv`, so inherited tokens, the target's `env` and anything the launcher adds are all covered — plus token shapes and URL userinfo), credential-bearing `--url` rejected.
- long transcripts stay interactive: `buildLogLines` takes a per-mount render memo (`createLogRenderCache()`), so the 50 ms activity tick reuses the whole render on an identity check and a new item only re-renders from the last completed `turn-end` on — a 2 000-turn transcript costs ~1.3 ms per frame instead of ~50 ms (width, folding, thinking and palette changes invalidate the memo; live worker progress only re-renders the open turn, ~0.7 ms, because a running lane is the only thing that reads it);
- agent status reporting: the interactive UI emits OSC 7501 Program Status reports (`app=dsh-tui`) so herdr-core (`hc`) and other supporting terminals see it as an agent: `idle` at the prompt, `working` during a turn, `blocked` (`permission`/`question`) while an approval or question modal is open, `done`/`error`/`idle` when a turn ends, and `state=clear` on quit; `DSH_TUI_PROGRAM_STATUS=0` disables the reports.

## How it attaches to a profile

For a run, `dsh-tui` writes a temporary `--patch` overlay that disables the profile's app runner rows (keeping startup providers that other rows inject), disables an empty `agent-preset-registry` when the profile defines no presets, and inserts the SDK startup provider plus the bridge plugin by `file://` URL (or the stock SDK server with `--stock`). Progress updates and other prompt sections come from each profile's own plugins, not the overlay. The profile itself is never modified.

The overlay is passed to `dsh` **last**, after any `patches` from your target config, so all of its entries — disabled rows, inserted rows and per-row config overrides — win over the profile and over your own patches. Row config overrides (`OverlayOptions.configOverrides`, keyed by row id) are written only for rows the composed profile actually has; ids the profile does not mount are dropped and reported as ignored in `/status`, `/diag` and `probe` rather than written as stray rows. Because a `dsh` row patch replaces a row's **whole** config, an override re-emits the row's complete config from the profile dump — every other key, nested maps and lists, and typed scalars (`false`, numbers, `!!js` values) verbatim — replacing only the keys the flag sets (so `--url` keeps `catalog: flare` and `--no-agents-md` keeps `progressUpdates: false`). Profile inspection (`--dump-config`) passes your target `patches` in the same order the launch does, so what `/status`, `/diag` and `probe` report is the profile that will actually boot.

### Profile extensions

The core is provider-agnostic: `src/ui/`, `src/core/` and the bridge's shared verbs know nothing about Flare's tool names, `/btw`, worker lanes or `flare/*` RPC methods. Everything a profile adds lives in `src/profiles/<id>/` behind the `ProfileExtension` interface (`src/profiles/types.ts`; types only):

- `src/profiles/flare/` — the Flare profile: worker result parsing (`tools.ts`), worker lanes and `/btw` cards (`render.ts`), `dsh-tui/worker-progress` / `dsh-tui/trunk-progress` handling plus `/btw` and `flare/allow-session` (`state.ts`), and `flareProfile` (`index.ts`: the `/btw` command, the `esc` shortcut wording, the busy placeholder, **Allow for session**, Esc cancelling a running `/btw`, the activity line and the animation timer while a `/btw` runs). It composes the shared render primitives exported by `src/ui/lines.ts` rather than duplicating them.
- `src/profiles/dst/` — the streamlined DSH-base profile (`dstProfile`): no Flare commands, lanes, placeholders or approval customisation; it adds argument summaries for DSH-base and custom-web tools (`web_search`, `web_fetch`, `firecrawl_search`, `firecrawl_scrape`, `subagent`, `todo_write`, `skill`) and is the module future DST work (plan/goal/permission badges, subagent lanes, todo/job/firecrawl rendering) grows into.
- `src/profiles/resolve.ts` — `resolveProfile({ bridgeMethods, rows, profile })` is capability-first: Flare when a `flare/*` method is advertised or an enabled `flare-agent`/`llm-flare` row is in the composed profile, DST otherwise, with the profile name consulted only when neither capabilities nor rows are known. `SessionController` resolves it once per connection (`controller.profile`) and the renderer, activity line, command dispatch, approval modal, Esc handling and 50 ms animation timer all consult it — so a non-Flare profile shows no `/btw`, no worker lanes, no **Allow for session** and no Flare placeholder.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build                     # compiles CLI and the bridge bundle
node scripts/ci-smoke.mjs      # real dsh smoke: fresh DSH_HOME + shipped headless profile (bridge + stock)
```

CI runs typecheck, tests, build, the real-dsh smoke and an `npm pack --dry-run` on `@deepseek-ai/dsh` 0.3.0-rc.4 and 0.3.0-rc.5.
