# dsh-tui

A small, freehand-shaped terminal UI for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) that attaches to whichever dsh profiles you point it at.

The foundation plan is in [docs/foundation.md](docs/foundation.md). **M0–M3 are implemented (M4 pending):**

- target config (`dsh-tui`, `freehand`, `flare` built in), profile inspection via `--dump-config`, launch-time overlay generation (no profile edits), the bridge plugin, and a JSON-RPC client;
- bridge extensions beyond the stock SDK server: `session/cancel`, `session/close`, `session/list` (titles/previews/updatedAt), `session/set-config`, `session/history`, `llm/catalog`, `llm/model`, `permission/catalog`, plus live token deltas (`dsh-tui/stream`, tapped from `llm/stream`);
- freehand's own interface, ported verbatim: **fullscreen by default** (alternate screen, scrollable transcript viewport with `PgUp`/`PgDn` and `Home`/`End`, transcript dumped to scrollback on exit) or `--inline` (`<Static>`); its palette, braille-f banner (with the active target), banded `›` user turns, ` ├─ ` / ` │` / `╰─ ✓ Worked for …` thread, ` ◇ ` reasoning titles, ` ● Doing…` shimmer activity line, ` ┆` and `─` rules, `› ` input with its placeholders, ` ❯ ` menu, paged shortcut grid, picker body, bash run summaries, shaded diffs and `context ━━… %` footer;
- slash menu and commands: `/help`, `/new`, `/resume` (session picker), `/sessions`, `/status`, `/cwd` (alias `/cd`), `/model`, `/effort`, `/permission` (preset picker), `/copy`, `/thinking`, `/quit`, aliases; `/compact`, `/permission <preset>`, `/plan`, `/goal` route natively through dsh and their `command/done` results appear in the transcript;
- sessions: `-c/--continue` and `--resume [id]` startup flags (`--resume` without an id opens the picker), session switching in one connection, titles from `session/title` or the first prompt, and replay of the last 40 turns on resume (injected system reminders filtered; hidden earlier turns noted);
- modals: tool approvals and `ask_user_question` (single-select, multi-select, typed answers; sequential multiple questions; Esc dismisses) with structured answers sent back to dsh;
- cursor editing, input history, `Ctrl+O` expand, `Ctrl+C` cancel, `Ctrl+D` quit, `Ctrl+J` newline, `Ctrl+K` kill-to-end-of-line, resize handling;
- flare-code-style footer: ` DSH  / <target> ` badge naming the active target, model + `· effort`, repo name, braille `Working… Ns · Esc abort`, and telemetry (`tok/s` measured over the active model step and held at the last step's rate during tool waits, `context pct% prompt/window` counting `inputTokens + cacheReadTokens`, cache `hit %`) — no progress bar;
- pi-style mouse in fullscreen: thinking blocks collapse to a muted ` ◇ Thinking...` label (click to reveal the whole reasoning, click again to fold); click a tool/bash block to fold or expand it; drag to select text (copy on release via OSC 52); double-click selects a word, triple-click the line; wheel scrolls (Alt×5); click the `↓ newer lines` indicator to return to the tail; pickers and the `/` menu take click selection and activation; `/mouse` toggles capture off for the terminal's own selection.

## Use

```sh
pnpm install
pnpm build
node dist/cli.js                          # TUI on the default target (flare)
node dist/cli.js --target dsh-tui         # TUI on another target (built-ins: flare, dsh-tui, freehand)
node dist/cli.js probe --target flare     # connect, report route/capabilities/diagnostics
node dist/cli.js raw --target flare "hi"  # one prompt, raw notifications
node dist/cli.js --profile web            # ad-hoc target for any dsh profile
node dist/cli.js -c                       # continue the most recent session in this directory
node dist/cli.js --resume <session-id>    # resume a specific session (replays its history)
node dist/cli.js --resume                 # open the resume picker on startup
pnpm test
```

Flags: `--target`, `--profile`, `--provider`, `--model`, `--effort`, `--cwd`, `--dsh-home`, `--inline` (scrollback UI instead of fullscreen), `-c`/`--continue`, `--resume [id]` (no id opens the picker), `--stock` (stock SDK server instead of the bridge), `--json`, `--yes`, `--overlay`.

Targets live in `~/.config/dsh-tui/config.toml`:

```toml
[targets.flare]
cwd = "~/src/somewhere"
# provider / model / effort default to the profile's agent-default-model row
```

## How it attaches to a profile

For a run, `dsh-tui` writes a temporary `--patch` overlay that disables the profile's app runner rows (keeping startup providers that other rows inject), disables an empty `agent-preset-registry` when the profile defines no presets, and inserts the SDK startup provider plus the bridge plugin by `file://` URL. The profile itself is never modified.
