# dsh-tui

A fast, terminal-native Ink/React TUI, JSON-RPC bridge, and profile wrapper for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).

## Why this project exists

`dsh-tui` has two goals:

1. **A personalized, high-ergonomics `dsh` TUI** — fullscreen and inline modes, fast memoized rendering, git-backed `/rewind` checkpoints, interactive `/diff` (with wide side-by-side split), opt-in per-turn timestamps, `/export`, `/config`, `/theme`, `!` local shell, `Ctrl+G` `$EDITOR`, smart paste folding, prompt queueing, and self-updates — attaching to any `dsh` profile without modifying it on disk.
2. **A standalone, customizable `flare-code`-compatible harness outside the Flare monorepo** — bundling the Flare continuation-gRPC provider, `scout`/`audit`/`modify` copy-on-write workers (with `grep` and safety screening), `/btw` side questions, mDNS `/servers` switching, and schema-constrained compaction cleanly as `dsh` plugins. Because everything in `dsh` is a Cordis plugin, `dsh` serves as an ideal modular substrate for customizing and extending the harness independently.

It works out of the box with **vanilla `dsh`** (no Flare server required), and enables the full Flare workflow whenever you attach `-p flare` to a Flare endpoint.

See [docs/architecture.md](docs/architecture.md) for the overlay, bridge, profile-isolation, rendering, and security architecture.

## Install & Quickstart

Requirements:

- **Node.js ≥ 24**
- **`dsh`** on `PATH` (tested against `@deepseek-ai/dsh` `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2`; `DSH_HOME` defaults to `~/.dsh`)

```sh
# Install globally from GitHub (npm 12+ requires --allow-git=root for git specs):
npm install -g --allow-git=root git+https://github.com/fizban007/dsh-tui.git
# Or pin a release tag:
npm install -g --allow-git=root git+https://github.com/fizban007/dsh-tui.git#v0.12.4

# Or install from a local checkout:
pnpm install && pnpm build && npm link
```

The primary CLI command is `dst` (`dsh-tui` is also installed as a collision-free alias matching the package name).

### Set up profiles

```sh
# Vanilla dsh only (no Flare server needed):
dst setup --only dsh-tui
dst

# Vanilla dsh + Flare profile:
dst setup --flare-url http://<flare-host>:8001
dst -p flare
```

`dst setup` writes portable profiles under `$DSH_HOME/profiles` (leaving existing profiles untouched unless `--force` is passed):

- **`dsh-tui`** (default) — `@deepseek-ai/dsh-base` plus the bundled progress-updates plugin.
- **`flare`** — `@deepseek-ai/dsh-base` + headless core with the packaged `plugins/flare` plugins (`llm-flare`, `flare-agent`, `flare-compaction`).

Options: `--flare-url <url>`, `--only <dsh-tui|flare>`, `--force`, `--dsh-home <dir>`, `--json`.

### Upgrade in place

```sh
dst update --check                # check whether a newer vX.Y.Z tag is available
dst update                        # upgrade global install or linked git checkout in place
```

`dst update` defaults to `https://github.com/fizban007/dsh-tui.git` (override with `--repo <url>` or `DSH_TUI_UPDATE_REPO`, pin with `--ref <tag|branch>`, or force with `--force`). Global npm installs build and pack in an isolated temp directory; linked git checkouts require a clean working tree and Git 2.14+ (`--no-overwrite-ignore`, so Git refuses to overwrite untracked or ignored files at write time), back up `dist/` before building, and automatically roll back the checkout and `dist/` on failure or interrupt while leaving any concurrent commits untouched.

### Release tarball

To build and verify a standalone tarball (`release/dsh-tui-<version>.tgz`):

```sh
npm run pack:release
npm install -g --ignore-scripts ./release/dsh-tui-<version>.tgz
```

## Usage

```sh
dst                               # start TUI on default profile (dsh-tui)
dst .                             # start TUI in the current directory (also: dst /path/to/repo)
dst -p flare                      # start TUI on the Flare profile
dst -p <any-dsh-profile>          # attach ad-hoc to any profile in $DSH_HOME/profiles
dst -c                            # continue the most recent session in this directory
dst --resume [id-or-title]        # resume by exact id, id prefix, or title; no arg opens the picker
dst --fork [id-or-title]          # fork a stored session and resume the child (bare forks the newest in cwd)
dst -w [name]                     # start the TUI in a git worktree (branch dst/<name>)
dst -w [name] --worktree-ref main # create the worktree from a branch, tag or commit ref
dst tui "fix the failing tests"   # start the TUI with an initial prompt (also: dst tui -- "...")
dst tui .                         # start the TUI in the current directory (dst tui -- . keeps literal ".")
dst -i "continue the refactor"    # start the TUI with an initial prompt (-i/--initial-prompt)
dst exec "Summarize src/cli.ts"   # run one headless turn (final answer on stdout only)
dst exec -w [name] "task"         # headless run inside a git worktree
dst probe [-p <name>]             # inspect route, capabilities, overlay, and diagnostics
dst doctor [--json]               # offline diagnostics for Node, dsh, profiles, git, terminal, overlayfs
dst raw [--yes] "prompt"          # protocol debugger: print raw JSON-RPC notifications
dst completions bash              # print shell completions (bash, zsh or fish)
dst --version                     # print version
```

Common CLI flags: `-p`/`--profile <name>`, `--provider`, `-m`/`--model <name>`, `-e`/`--effort <name>`, `--cwd <dir>` (`--repo <dir>` alias) or a single positional `[dir]`, `--dsh-home <dir>`, `--inline` (scrollback mode instead of fullscreen) and `--fullscreen` (default; mutually exclusive with `--inline`), `-c`/`--continue`, `--resume [id-or-title]`, `--fork [id-or-title]`, `-i`/`--initial-prompt <prompt>`, `-w`/`--worktree [name]`, `--worktree-ref <ref>`, `--stock` (stock SDK server instead of the bridge), `--json`, `--yes`, `--overlay`, `--help`, `-V`/`--version`.

`--resume <id-or-title>` resolves in order: exact session id, unique id prefix (at least 6 characters), exact normalized title (`fix-login-bug` matches `Fix login bug`), then unique normalized title substring. Ambiguous or missing matches fail cleanly with the candidate list (`<short-id>  <title>`) instead of guessing. `dst doctor` runs entirely offline (no network, bridge startup or dsh child except `dsh --version`/`git --version`) and prints `ok`/`warn`/`fail` checks with actionable hints; `--json` returns `{ ok, checks }`.

`-w` / `--worktree [name]` resolves the base repository from `--cwd`/`--repo` (or the current directory), creates or reuses a worktree at `$XDG_STATE_HOME/dsh-tui/worktrees/<repoSlug>/<name>` on branch `dst/<name>`, and switches the session's effective working directory to it. An explicit name must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` with no `..`; omitting the name generates `wt-<yyyymmdd-hhmmss>-<4hex>` (use `--` before a prompt, e.g. `dst exec -w -- "fix tests"`, when leaving the name out). `--worktree-ref <ref>` sets the start point (branch, tag, commit or other commit-ish) for a newly created worktree via `git worktree add ... -- <ref>`; it requires `-w`/`--worktree` (otherwise exit `2`), rejects empty, NUL/control-character and flag-like (`-...`/`--...`) refs before invoking git, and is ignored safely when an existing registered worktree is reused (its branch and commits are never reset or clobbered). Existing registered worktrees are reused; branch or path collisions fail with a clear error; non-git directories exit `2`. Worktrees are never auto-deleted on exit. In the TUI the path and branch appear as a startup notice; `dst exec` prints them on stderr.

`-i <prompt>` / `--initial-prompt <prompt>` starts the interactive TUI with an initial prompt; `dst tui <prompt>` and `dst tui -- <prompt>` are equivalent (multiple positional words are joined with spaces). The prompt dispatches only after startup session selection (`--resume`/`-c`/`--fork`) completes, so it lands in the selected session, and a failed selection hands it back as an editable draft instead of submitting it into the wrong session. Combining `-i` with a positional `tui` prompt exits `2`, `-i` on `exec`/`probe`/`raw`/`setup`/`update`/`doctor`/`completions` exits `2`, and bare `dst <typo>` still rejects unknown subcommands with exit `2`.

Interactive launch also accepts one positional directory (`dst .`, `dsh-tui .`, `dst /path/to/repo`, `dst ./subdir`) and uses it as the workspace directory like `--cwd` (e.g. `dst --profile flare .`, `dst . --resume`, `dst -i "hi" .`). Known subcommands always win over a same-named directory in the current directory (`dst setup` runs setup even if `./setup/` exists); use a path-qualified form (`dst ./setup`, `dst /abs/path/setup`) to launch in that directory instead. An explicit `--cwd`/`--repo` wins over a bare `.` (`dst --cwd /explicit .` keeps `/explicit`), while an explicit `--cwd`/`--repo` combined with a different positional directory exits `2`; typo'd commands and missing paths (`dst setp`, `dst nonexistent-dir`) still fail as unknown commands with exit `2`. With the explicit `tui` subcommand, a sole `.` sets the working directory instead of becoming an initial prompt (`dst tui .`), while `dst tui -- .` still passes the literal prompt `.` and `dst tui "explain this repo"` / `dst tui --resume <id>` are unchanged.

`dst completions <bash|zsh|fish>` prints a zero-dependency, offline completion script for both `dst` and `dsh-tui` covering all subcommands and flags, value choices (`--output-format`, `--effort`, `--permission`, `--only`, `completions` shells) and dynamic `-p`/`--profile` completion. Profile names are read safely as data from `[profiles.<name>]` table headers in `~/.config/dsh-tui/config.toml` (`$XDG_CONFIG_HOME` respected) plus directories under `$DSH_HOME/profiles/`, with built-in fallbacks `dsh-tui` and `flare`; a missing or unsupported shell exits `2` with usage.

Flare profile overrides: `--url <url>` (`llm-flare.baseURL`), `--allow-unsafe` (`flare-agent.allowUnsafe`), `--no-agents-md` (`flare-agent.loadAgentsMd: false`).

### Headless Automation (`dst exec`)

`dst exec` runs non-interactive turns across both `dsh-tui` and `flare` profiles with clean stdout/stderr separation and deterministic exit codes:

```sh
# Clean text output (stdout = final answer only, quiet stderr on success):
dst exec "Summarize the recent changes"
cat prompt.txt | dst exec -p flare -
dst exec --prompt-file task.md --image screenshot.png

# Single JSON result or bounded, redacted NDJSON event stream:
dst exec --output-format json "List failing tests"
dst exec -p flare --json --include-deltas "Audit src/ui/lines.ts"

# Resume / continue headless sessions with explicit permissions and guardrails:
dst exec -c --permission workspace-write --add-dir /path/to/shared --timeout 2m "Finish the refactor"

# Flare native structured outputs (enforced via Helios AnswerConstraint; fails closed with exit 2 on non-Flare profiles):
dst exec -p flare --output-json "Return {ok, summary}"
dst exec -p flare --output-schema schema.json "Extract findings"
dst exec -p flare --output-lark grammar.lark "Emit structured report"

# CI guardrails and isolated checkouts:
dst exec -p flare --tools scout,audit --max-turns 8 "Audit src/ for race conditions"
dst exec -p flare --disallowed-tools modify "Read-only triage"
dst exec -w ci-check --permission workspace-write "Fix the failing tests"
```

Key `dst exec` flags:
- **Inputs:** positional `<prompt...>`, piped stdin or `-`, `--prompt-file <path>`, repeatable `--image <path>` (PNG/JPEG/WebP/GIF magic-byte verified).
- **Sessions & permissions:** `--resume <id-or-title>`, `-c`/`--continue`, `--permission <preset>`, repeatable `--add-dir <dir>` (merged into `sandbox-policy` writable roots), `--max-tokens <n>`, `--timeout <duration>`, `--allow-truncated`, `--yes` (auto-approve SDK `approval/request`), `--allow-unsafe` (Flare safety bypass), `--allow-denied` (do not fail on denied approvals).
- **CI guardrails:** `--max-turns <n>` (positive integer; cancels the turn when an assistant/model step beyond `n` is attempted, emits `status: "max_turns"`, prints a stderr diagnostic, exits `1`, or `0` with `--allow-truncated`), repeatable comma-separated `--tools <list>` and `--disallowed-tools <list>` (applied through the capability-gated `session/tool-filter` bridge verb to the live agent on both DSH and Flare profiles; effective set is `allowed \ disallowed`; empty names/contradictory allow+deny exit `2`; stock servers or bridges without the verb fail closed with exit `2` before `session/query`), and `-w`/`--worktree [name]` (git worktree path/branch reported on stderr, reuse on repeat, never deleted).
- **Output:** `--output-format text|json|ndjson` (`--json` aliases `ndjson`), `--include-deltas` (stream `reasoning_delta`/`text_delta` in `ndjson`), `--verbose` / `--show-thinking` / `--print-session-id` (stderr diagnostics in `text` mode). In `ndjson`, non-`final` events are secret-redacted and bounded (8 KiB/field, 32 KiB/line) while terminal `final.text` stays lossless; `json`/`ndjson` emit structured `{ type: "error" }` JSON on stdout even for CLI or pre-connect failures.
- **Exit codes:** `0` clean completion (`--allow-truncated` makes truncated/max-turns exits `0`) · `1` runtime/turn error, truncated output, max-turns cap, or denied approval · `2` usage/validation error, contradictory/unsupported tool filter, or unsupported profile constraint · `124` timeout · `129` `SIGHUP` · `130` `SIGINT` · `143` `SIGTERM`.

## Features

- **Optional git worktrees** (`-w [name]` / `--worktree [name]`, `--worktree-ref <ref>`): thin `git worktree add ... -- <ref>` wrapper under `$XDG_STATE_HOME/dsh-tui/worktrees/<repoSlug>/<name>` on branch `dst/<name>`, reusable and never auto-deleted (an existing worktree ignores `--worktree-ref` without resetting its branch), for both the interactive TUI and `dst exec`.
- **Fullscreen & `--inline` modes** with full CommonMark/GFM streaming Markdown, clickable OSC 8 links, 14 built-in themes + `ansi` terminal-native mode + custom `[themes.<name>]` overrides (filterable live-preview `/theme` picker with startup `OSC 11 + DA1` background detection), configurable preferences in `/config` (`freehand` vs `spineless` rail, timeline rail, banner, density, minimal footer, notifications and opt-in per-turn Timestamps), and responsive narrow-terminal footer degradation.
- **Coding-loop ergonomics:**
  - `!cmd` local shell passthrough (foldable transcript card, `Esc` cancel, never sent to the model)
  - `Ctrl+G` external `$VISUAL`/`$EDITOR` composer with clean TTY suspend/restore
  - Smart paste folding (`[Pasted #N · M lines]` pills that expand verbatim on send and `Ctrl+G`)
  - Image attachments in the prompt: `Ctrl+V` / `Alt+V` attach a clipboard image (async, non-blocking native reader for Wayland `wl-paste`, X11 `xclip`, macOS `pngpaste`/`osascript`), dropping or bracketed-pasting a local image path attaches it, and `@image.png` completions attach an image file as an atomic `[Image #N]` pill with a compact `[Image #N · PNG · 42 KB]` summary; Enter submits text + image blocks (or an image-only turn) through `session/query` `contentBlocks`, up to 8 images per turn (16 MiB each). Pills survive cursor motion, Backspace/Delete, `Ctrl+Z` undo and `Alt+S` stash/swap; invalid or oversized files warn cleanly instead of attaching.
  - Prompt queueing while busy (`Enter` steers at the next step boundary, `Tab` queues for auto-drain on turn completion, `↑` pops to edit)
  - `/btw <question>` read-only side questions (available mid-turn or idle on both `dsh-tui` and `flare`)
  - Background jobs and individual subagent control on the `dsh-tui` profile: `/jobs` lists this session's jobs (running first, bounded, with `/jobs kill <id>` when the bridge advertises job-kill) and `/subagents` opens an interactive overlay listing active/recent and nested child runs from the authoritative durable snapshot (`dst/subagents`, with live status, capacity, diagnostics, bounded timing/token stats and stable `#n` indices): `j/k` or arrows select, `Enter`/`l` opens the wrapped `Transcript` tab (fed by the capability-gated `dst/subagent-transcript` viewer, with a clear separator/badge for fork-inherited parent rows), `b` returns to the list, `c` cancels the selected running child, `r` refreshes, and auto-refresh polls only while a relevant child is running (paused while inline input is open); `/subagents <#|id|path>` opens a child's transcript directly. Pressing `i`/`s` on either tab opens an inline steer/queue input bar for the selected continuable child (default `steer`, `Tab` toggles `steer`/`queue`, `Enter` sends, `Esc` cancels input without closing the overlay, paste appends, `Ctrl+C` always closes); `/subagents steer|queue <#|id|path> <text>` sends the same way from the command line. Both route through the capability-gated `dst/subagent-steer` verb, which fails closed on ownership and resumability (`listDescendants` + `kind: 'child'` + `mode: 'continuable'`), strips controls/bidi while preserving newlines/tabs, caps text at 16 KiB UTF-8, prefers `subagents.prompt` and falls back to `sendMessage` from the live root agent. The overlay seam is generic (`onKey`, `onPaste`, clamped `autoRefreshMs`, sanitized `footerHints`) and older bridges fall back to the static card/live stream; closing a session best-effort drains its live root's descendants through `subagents.drainDescendants` so child runs do not outlive the session. Running lanes stay bound to their child after the immediate tool result (including parallel calls and `subagent_fork`) and a running-only dock strip above the composer shows the first active child with a `/subagents` hint, taking zero rows when idle. `/subagents cancel [#|id|path]` interrupts one running child through the mounted subagent runner without stopping the main turn. Flare and stock profiles keep these DST verbs off their surfaces.
  - Dynamic `/<skill-name>` autocomplete for loaded DSH skills with user invocation enabled (tab-completes with a trailing space and submits through the normal prompt path so DSH injects the skill instructions)
  - `/plugins` interactive plugin & bundle manager (gated on `plugins/list`; profile-agnostic): lists bundles, optional plugins/tools and a collapsible Core (locked) group with status, source, Tier 1 `[⚠]` and `[locked]` badges, sanitized descriptions/errors and search across id, patchId, title, module name, bundle, description, source and phase. A built-in two-line header includes a symbol legend (`[●]` enabled, `[○]` disabled, `[~]` loading, `[!]` failed, `[↗]` not installed, `[⚠]` confirm to disable), and `Tab` / `Shift+Tab` cycles deterministic sorting by Status (default), Name, Type or Custom / Official while preserving the active filter and selected row. Enter toggles (spaces type into the filter, never toggle), Tier 1 disables open a Cancel-default confirmation, locked/read-only/not-installed rows show calm inline hints, and a 3-tier guard (`BRIDGE_PROTECTED_PLUGINS`) hard-refuses Tier 0 essentials/management locks and requires confirmation for Tier 1 model-route/compaction/permission/auth/storage plugins. Installation-shipped optional bundles (e.g. `@deepseek-ai/dsh-timeline`, `availability: 'installation'`) are treated as available and toggleable with the normal `[○]`/`[●]` badges without `dsh plugin add`. On `dsh-tui` changes apply live through HMR and refresh the picker in place; on profiles without HMR (`flare`) changes persist to the profile patch and pin a one-key `↻ Restart & resume session` action that respawns `dsh` with fresh `--dump-config` and resumes the current session.
  - **DST timeline integration** (capability-gated on the bridge's `timeline` projection support): a one-row composer strip with the active tree's segmented progress bar, `NN.NN%`, non-retired leaf counts and a `/timeline` hint; concise transcript cards for all five `timeline_*` tools (including the `timeline_tasks` delta receipt); and a read-only `/timeline` Tasks / Reports overlay built on the generic `ProfileOverlay` seam. The Tasks tab shows the active tree first (multi-tree supported), status/priority hierarchy, leaf `done/total` or group progress, notes/details and empty states; Reports groups saved reports by period (`15m`/`1h`/`4h`), newest first, with continuation error/truncation states and wrapped summary bullets. `/timeline @plan.timeline.json [--continue] [--copy]` forwards to DSH's native importer while a busy turn refuses with a flash, and an unavailable capability shows a dim `/plugins` hint without leaking to the model.
  - In-TUI `/doctor` offline diagnostics card (Node.js, `dsh`, `DSH_HOME`/profiles, git, clipboard, terminal/TTY) sharing `dst doctor` checks and secret redaction
  - Interactive scrollable `/diff [all|unstaged|staged]` overlay with intra-line word diffs; press `s` at ≥140 columns to toggle a side-by-side split view (old/deletions left, new/additions right with a `│` divider, line numbers, hunk headers and word-diff highlights), which gracefully falls back to unified below 140 columns with a `≥140 cols` hint and clamps scroll on toggle/resize
  - Opt-in per-turn timestamps: `/timestamps [on|off]` or `/config` → Timestamps (or `[ui] timestamps = true`) right-aligns a compact dim local `HH:MM` label on each user turn's first band row (off by default; timestamped turns draw no extra rows)
  - `/export [path]` redacted Markdown export, `/status` KV-cache/token breakdown, `/context` loaded-context report (model, window, tokens, messages, tools, instructions, skills, MCP), and `/rename <new title>` persistent session titles
- **Sessions, `/fork`, and `/rewind`:**
  - Shared `$DSH_HOME/sessions` store across profiles with full paged history replay, `/fork [name]` branching, and `/sessions` / `/resume` pickers that filter metadata locally and — when the profile mounts `ctx.sessionSearch` (DSH 0.4.x base profiles, including `dsh-tui` and `flare`) — debounce workspace full-text search across prompts, responses, thinking and tool activity, showing compact `[field] snippet` badges and body-matched sessions that can be resumed directly (with a dim `indexing…` hint while the cold index builds; DSH 0.3.x / profiles without search keep the local filter).
  - Fork lineage in `/sessions` & `/resume`: forked children indent under an on-page parent with `├─ ` / `└─ ` tree markers, while a fork whose parent is on another page shows a compact `fork of <parent8>` tag.
  - Session deletion: capability-gated `/delete [id-or-title]` (no argument opens a picker of non-current sessions), `Ctrl+D` on a highlighted non-current `/sessions` row, and an always-confirm modal defaulting to Cancel; confirming deletes through DSH's verified deletion service (never raw file removal), refuses the active/live session, cleans up the local checkpoint store, and reports a clear notice. Launch with `dst --fork [id-or-title]` (or `dst --resume <id> --fork`) to fork a stored session at startup and open the child.
  - Automatic per-turn git working-tree checkpoints (last 50 turns, temporary index so staged changes stay untouched, worktree-isolated, fail-closed git neutralisers) with staged crash-recovery markers (`PendingRewind`) and `/rewind 0` undo/swap.
- **Flare profile (`-p flare`):**
  - Two-level coordinator with isolated copy-on-write `scout`, `audit`, and `modify` workers (`read`, `grep`, `edit`, `write`, `shell`, `finish`, plus `view_image` and visual `image_pins` on vision-capable servers).
  - Live worker lanes with rolling tool activity, fixed-height worker thinking preview (1 reserved row by default, 5 reserved rows in `/thinking full` for jitter-free parallel lanes), `/btw` side questions off the live trunk continuation, and `/servers` mDNS discovery + live endpoint switching with credential confirmation.
  - Live compaction threshold control: `/compaction [0.50-0.95 | 50%-95%]` reports or sets the Flare `thresholdRatio` (`0.50`–`0.95`, default `0.85`) through the capability-gated `flare/set-compaction-threshold` bridge verb so subsequent compaction checks honor the new value; the command is hidden on `dsh-tui` and `--stock`/bare bridges.
  - Structured approval modals with visible control-character escaping and `v` full-command inspection.

## Commands, Keys & Mouse

**Slash commands:**
- **Conversation:** `/copy [n | code [n]]`, `/diff [all|unstaged|staged]`, `/export [path]`, `/thinking`
- **Session:** `/new` (`/clear`), `/resume`, `/sessions`, `/delete [id-or-title]`, `/fork [name]` (`/branch`), `/rename <new title>`, `/rewind [n]`, `/status`, `/context`, `/cwd` (`/cd`), `/preset`, `/quit` (`/exit`)
- **Model & settings:** `/model`, `/effort`, `/config`, `/theme [auto|<name>]`, `/plugins`, `/mouse`, `/timestamps [on|off]`, `/compaction [0.50-0.95 | 50%-95%]` (`flare` profile; gated by `flare/set-compaction-threshold`), `/diag`, `/doctor`, `/help`
- **Profile-specific:** `/btw <question>` (`dsh-tui` and `flare`); `/todos`, `/skills [filter]`, `/mcp`, `/jobs [kill <id>]`, `/subagents [<#|id|path>|cancel [#|id|path]|steer|queue <#|id|path> <text>]` (`dsh-tui` profile; `/skills`, `/mcp`, `/jobs` and `/subagents` appear when the attached bridge advertises the mounted services — Flare disables `jobs` and `subagent` so those DST commands stay hidden there); loaded user-invocable skills also appear as dynamic `/<skill-name>` rows in the `/` menu and `/help` (Tab inserts `/<skill-name> ` and Enter submits the prompt for DSH to expand; built-in commands win name collisions); `/servers [<url>|rm <url>]` and `/compaction [0.50-0.95 | 50%-95%]` (`flare` profile); `/compact`, `/permission`, `/plan`, `/goal` when served by the attached profile.

DST also exposes `/timeline [@file [--continue] [--copy]]` when the attached bridge advertises `timeline/state` (enable `@deepseek-ai/dsh-timeline` in `/plugins`): with no arguments it opens the read-only Tasks / Reports overlay; with an `@file` checkpoint it forwards the raw command to DSH's native importer.

**Keybindings:**
- `Enter` send / steer while busy · `Tab` complete / queue while busy · `Shift+Tab` cycle permission preset · `Alt+Enter` / `Ctrl+J` newline
- `↑↓` history (navigates lines first in multi-line drafts) · `Ctrl+R` searchable prompt history
- `@` ranked workspace file mentions (`@!` includes hidden files; `@file:10-50` pins a line range) · `!` local shell passthrough
- `Ctrl+A`/`Home`, `Ctrl+E`/`End`, `Ctrl+K` line editing · `Alt+←`/`Ctrl+←`, `Alt+→`/`Ctrl+→`, `Alt+B`/`Alt+F` word jumps · `Alt+D` delete word forward
- `Ctrl+W` delete word back · `Ctrl+Z` undo draft (bounded, coalesced typing) · `Alt+S` stash/swap/restore draft (auto-restores a stashed draft after submit) · `Ctrl+G` edit in `$EDITOR`
- `Ctrl+O` expand/collapse tools & worker traces · `Ctrl+T` expand/collapse thinking · `Alt+P` model picker · `Alt+↑`/`Alt+↓` jump turns · `Ctrl+F` transcript search
- `Ctrl+V` / `Alt+V` attach a clipboard image · drop/bracketed-paste a local image path or accept an `@image` mention to attach it as `[Image #N]` (atomic pill; `Ctrl+Z` undo, `Alt+S` stash/restore, 8 per turn, 16 MiB each)
- `Esc` cancel (`/btw` first; Flare workers interrupt the active tool first, then a second `Esc` stops the turn) · `Esc Esc` on empty idle prompt opens rewind picker
- `PgUp`/`PgDn`/`Home`/`End` scroll · `Ctrl+L` redraw · `?` shortcuts on empty prompt · `Ctrl+C` cancel/clear/quit · `Ctrl+D` quit when empty (in `/sessions`, deletes a highlighted non-current row after confirmation when advertised)
- In `/diff`: `↑↓`/`j`/`k` scroll · `PgUp`/`PgDn` page · `Tab` switch (All/Unstaged/Staged) · `s` toggle unified/side-by-side at ≥140 cols · `r` refresh · `Esc`/`q` close
- In a profile overlay (e.g. `/timeline`): `Tab`/`Shift+Tab` switch tabs · `↑↓`/`j`/`k` scroll · `PgUp`/`PgDn`/`u`/`d`/`Space` page · `Home`/`End`/`g`/`G` jump · `r` refresh · `Esc`/`q`/`Ctrl+C` close

**Mouse:** click thinking/tool blocks, worker lanes, `/btw` cards, or user prompt arrows to fold/expand; drag to select and copy via OSC 52; wheel scrolls transcripts and modals; right-edge timeline rail jumps directly to turns; `/mouse` releases mouse capture to the terminal.

## Configuration

User configuration lives at `~/.config/dsh-tui/config.toml` (`$XDG_CONFIG_HOME` respected). Built-in profiles are `dsh-tui` (default) and `flare`; any other `-p <name>` attaches ad-hoc to `$DSH_HOME/profiles/<name>`. Set top-level `default` (or `DSH_TUI_PROFILE`) to change the default profile when `-p` is omitted.

Each `[profiles.<name>]` table configures one launch profile. Its optional `dshProfile` field aliases an underlying `$DSH_HOME/profiles/<dshProfile>` directory passed to `dsh -p` (defaulting to `<name>` when omitted; an inner `profile` key is rejected and points to `dshProfile`). Legacy pre-profile tables fail fast with a rename error pointing to `[profiles.<name>]`.

```toml
default = "flare"                   # optional default profile (CLI -p > DSH_TUI_PROFILE > default > dsh-tui)

[ui]
theme = "auto"                      # auto, dark, light, flare, tokyo-night, catppuccin-mocha, ansi, ...
darkTheme = "catppuccin-mocha"      # optional dark palette when theme = "auto"
lightTheme = "catppuccin-latte"     # optional light palette when theme = "auto"
rail = "freehand"                   # freehand | spineless
timelineRail = "auto"               # auto | off
banner = "full"                     # full | compact | hidden
density = "comfortable"             # comfortable | compact
footer = "full"                     # full | minimal
timestamps = false                  # show a compact local HH:MM on each user turn (off by default)
notify = "auto"                     # auto | off | bel | osc9 | osc777 (turn complete, approvals, input)

[themes.my-tokyo]
name = "My Tokyo"
extends = "tokyo-night"
accent = "#FF9E64"

[profiles.flare]
dshProfile = "flare"                # optional; defaults to the profile name; aliases another dsh profile
dshHome = "~/.dsh"                  # optional; default $DSH_HOME or ~/.dsh
cwd = "~/src/project"               # optional; must exist
provider = "flare"                  # optional override
model = "local-model"
effort = "high"
patches = ["~/patches/extra.yml"]   # optional extra --patch overlays

[profiles.flare.env]
SOME_FLAG = "1"
```

Precedence: CLI flags > `DSH_TUI_PROFILE` (profile name) / `[profiles.<name>]` > dsh profile `agent-default-model` > built-in defaults. UI settings resolve `DSH_TUI_THEME` > `$XDG_STATE_HOME/dsh-tui/preferences.json` (saved via `/theme`, `/config` and `/timestamps`, including the Notifications and Timestamps rows) > `[ui]` defaults (including read-only `timestamps` and `notify`) > built-in defaults. `notify = "auto"` picks OSC 777 for Ghostty/kitty/VTE/rxvt, OSC 9 for iTerm2/WezTerm/Windows Terminal/ConEmu, and BEL inside tmux/screen or on unknown terminals.

Environment variables:
- `DSH_HOME` — `dsh` home / session store (default `~/.dsh`)
- `DSH_TUI_PROFILE` — override the default profile when `-p`/`--profile` is omitted
- `DSH_TUI_DSH_BIN` — alternate `dsh` executable (default `dsh`)
- `DSH_TUI_DSH_ROOT` — override the `dsh` installation the bridge resolves from
- `DSH_TUI_THEME` — override theme (`auto`, any built-in theme ID/alias such as `tokyo-night` or `ansi`/`terminal`, or a custom theme ID)
- `DSH_TUI_UPDATE_REPO` — override default repository URL for `dst update`
- `DSH_TUI_PROGRAM_STATUS` — set to `0` to disable OSC 7501 status reports
- `DSH_TUI_DEBUG_LAYOUT` / `DSH_TUI_WORKER_TRACE` — opt-in dev/test layout and worker-progress trace files

## Bundled Profiles & Plugins

- [plugins/flare/README.md](plugins/flare/README.md) — configuring and using the bundled Flare plugins (`llm-flare`, `flare-agent`, `flare-compaction`).
- [plugins/emacs/README.md](plugins/emacs/README.md) — installing, toggling, and speaking to the standalone `@alex/dsh-emacs` local Unix-socket bridge for Emacs 31.
- [profiles/README.md](profiles/README.md) — the `dsh-tui` and `flare` profile templates installed by `dst setup`.

## Development & Contributing

```sh
pnpm install
npm run typecheck               # TypeScript (tsconfig.json) + checkJs on plugins/flare (tsconfig.flare.json)
npm run build                   # compile CLI and bundle bridge (dist/)
npx vitest run                  # unit and integration tests (including profile isolation, import cycles, public hygiene)
node --test plugins/flare/tests/*.test.mjs
node --test plugins/emacs/tests/*.test.mjs
npm run pack:release            # build and verify release tarball
node scripts/ci-smoke.mjs       # real-dsh smoke test in a fresh DSH_HOME
```

Contributions are welcome! Before opening a pull request:
- Keep core `src/core/` and `src/ui/` strictly profile-agnostic (profile behavior belongs behind `src/profiles/`).
- Add regression tests for bug fixes and new behaviors, and ensure all four verification commands above pass cleanly.
- Keep machine-local paths, private addresses, and credentials out of tracked files (`test/public-hygiene.test.ts` and `npm run pack:release` check this in CI).
- See [AGENTS.md](AGENTS.md) for architecture invariants and agent-assisted contributor conventions.

## License & Acknowledgments

Licensed under the **Apache License, Version 2.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

- The Flare continuation protocol (`plugins/flare/proto/continuations.proto`) and Flare profile compatibility are derived from NVIDIA's [hyperflare-inference](https://github.com/NVIDIA/hyperflare-inference) (Apache-2.0).
- The TUI dark/light colour palettes, input-area chrome layout, and log grammar in `src/ui/` are inspired by and adapted from Microsoft's [FreeHand](https://github.com/microsoft/FreeHand) (MIT License).
