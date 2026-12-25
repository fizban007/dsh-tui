# Architecture

`dsh-tui` is a terminal UI, JSON-RPC bridge, and profile wrapper around the [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness). Because `dsh` composes providers, agents, tools, and compaction as Cordis plugins, `dsh-tui` can attach to any existing `dsh` profile—and also bundle a standalone, customizable `flare-code`-compatible profile—without modifying either `dsh` or the Flare monorepo.

## Attachment & Ephemeral Overlay

When you launch `dst` (or `dsh-tui`), it never modifies `$DSH_HOME/profiles/<name>` on disk (`src/core/overlay.ts`):

1. It inspects the target profile's composed Cordis configuration (including any user-configured `patches` from `~/.config/dsh-tui/config.toml`).
2. It writes a temporary `--patch` YAML file in a private temp directory that disables the profile's stock app runner rows, applies CLI overrides (`--provider`, `--model`, `--effort`, `--url`, `--allow-unsafe`, `--no-agents-md`) only to rows present in the composed profile, and inserts `sdk-app-startup` plus `dist/dsh-tui-bridge.mjs` by `file://` URL (or uses the stock SDK server under `--stock`).
3. It spawns `dsh` with that overlay passed last so overrides take precedence, and removes the temporary overlay directory on exit or termination signal (`SIGINT`, `SIGTERM`, `SIGHUP`).

## JSON-RPC Bridge & Capability Gating

`src/bridge/` extends the stock `dsh` SDK JSON-RPC server with TUI-oriented verbs and live streaming notifications:

- **Core session & model verbs:** `session/cancel`, `session/close`, `session/steer`, `session/list`, `session/set-config`, `session/history` (paged), `session/fork`, `llm/catalog`, `llm/model`, `permission/catalog`, `preset/list`, `preset/select`.
- **Optional profile verbs:** `dst/btw`, `dst/btw-cancel` (read-only forked side questions on standard `dsh` profiles); `flare/allow-session`, `flare/btw`, `flare/btw-cancel`, `flare/discover-servers`, `flare/set-endpoint` (Flare profile).
- **Streaming notifications:** `dsh-tui/stream` (token deltas), `dsh-tui/subagent-progress`, `dsh-tui/worker-progress`, and `dsh-tui/trunk-progress`.

Every optional verb and notification is capability-gated (`src/bridge/capabilities.ts`): the bridge advertises and wires a verb only when the active profile mounts the Cordis service it requires (e.g., `sessionData`, `permissionPresets`, `agentPresets`, `subagents`, `flare`). Stock-server mode (`--stock`) degrades cleanly without requiring bridge-only features.

## Core / Profile Isolation

Core `src/core/` and `src/ui/` are strictly profile-agnostic: they never import `src/profiles/*` or `plugins/flare/`, and never hardcode profile tool names, slash commands, or profile-specific RPC methods.

- Profile behavior plugs in through the `ProfileExtension` seam (`src/profiles/types.ts`), selected capability-first by `src/profiles/resolve.ts`.
- `src/profiles/dst/` implements standard `dsh` profile features (`/btw` read-only side questions, `/todos`, plan mode, goal progress, subagent lanes, footer badges, `/export` enrichment).
- `src/profiles/flare/` implements Flare UI features (worker lanes with live `grep`/tool rows and fixed-height 1-row/5-row thinking previews, `/btw` side-question cards, `/servers` mDNS discovery and live switching, structured approval modals, `/permission` badge).
- `src/profiles/btw.ts` holds shared `/btw` state, cancellation, and width-clamped card rendering helpers used by both profile adapters without coupling `dst/` and `flare/` or leaking into core `src/ui/`.
- `plugins/flare/` is a standalone JS plugin package (`index.js`, `agent.js`, `compaction.js`) checked with `tsconfig.flare.json` (`checkJs`) that never imports from `src/`.

Architectural boundaries are enforced in CI by `test/profile-isolation.test.ts` and `test/import-cycles.test.ts` (zero runtime or type-only import cycles across `src/`).

## Rendering & Terminal Invariants

`src/ui/` supports fullscreen mode (default, alternate screen) and `--inline` mode (Ink `<Static>` for settled rows + live region for active output):

- **Fullscreen 1-row invariant:** Fullscreen paints exactly `viewportHeight` rows with no embedded `\n` inside `RenderedLine` spans (`wrapParagraphs`, never `wrapSpans` for multi-line text), width-clamped using Ink-compatible grapheme widths and passed through `sanitizeRow` (`src/ui/text.ts`).
- **Approval safety:** Every `action: 'approval'` modal (both core and profile-supplied) passes through `normalizeApprovalPreview` (`src/ui/chrome.ts`), which caps huge payloads (256 KiB / 5,000 lines, memoized per approval/width) and visibly escapes control and bidi characters (`␛`, `␍`, `\uXXXX`) before sanitization so hidden terminal escape sequences cannot slip past `v` full-command inspection.
- **Terminal probes & `$EDITOR`:** Startup `OSC 11 + DA1` background detection (`src/ui/theme.ts`) holds raw mode until the DA1 sentinel settles so trailing device-attribute replies never echo into the terminal. `Ctrl+G` (`src/core/editor.ts`) suspends Ink, detaches SGR mouse listeners, pauses the libuv read handle cleanly, ignores `SIGINT` while the editor owns the TTY, and prevents post-shutdown repaints on `SIGTERM`/`SIGHUP`.
- **Performance:** Transcript rendering is memoized per mount so clock-only ticks reuse the rendered output and streaming appends re-render only the active tail.

## Security & Checkpoint Guarantees

- **Fail-closed git neutralisation:** Rewind checkpoints (`src/state/checkpoints.ts`), `/diff` (`src/core/gitDiff.ts`), and Flare's `git check-ignore` / git-tree helpers (`plugins/flare/src/`) never run repository-controlled hooks, `core.fsmonitor`, `diff.external`, pagers, replace refs (`GIT_NO_REPLACE_OBJECTS=1`), or `filter.*`/`diff.*` drivers. Executable driver keys are enumerated with `LC_ALL=C` + `--null` as raw byte buffers (failing closed on non-UTF-8 keys or listing overflow) and nulled via `GIT_CONFIG_COUNT`.
- **Worktree-isolated checkpoints & crash recovery:** Checkpoints are stored per session under `$XDG_STATE_HOME/dsh-tui/checkpoints/` (`0700`/`0600`, version 2, PID+token lock) using a temporary index so the user's staged index is never disturbed. `/rewind` stages a `0600` `PendingRewind` sidecar after `session/fork` and before `restoreGitTree`; recovery on resume snapshots the live tree first so edits made after a crash or refused rewind are never overwritten.
- **Rewind line-ending contract:** Restored files carry the repository's own line endings, not raw blob bytes. Captures write their tree with `git add -A` + `git write-tree`, so blobs hold the canonical clean-converted form, and `restoreGitTree` writes them through the conversion `git checkout` applies — `core.autocrlf`, `core.eol`, and `.gitattributes` `text`/`eol` — which is deliberately not neutralised (only executable `filter.*`/`diff.*` drivers are). The unchanged-file comparison (`git diff <tree>` against the restore's temporary index) runs through the same conversion, so a file already in the configured worktree form is neither reported changed nor rewritten.
- **Flare workspace containment:** `plugins/flare/src/workspaces.js` enforces canonical `realpath` containment for `read`, `edit`, `write`, `grep`, and `shell` (blocking symlink escapes and `.git/` access); `hydrateImagePins` applies the same post-`realpath` containment, `.git/` refusal, `stat`-before-read regular-file/size checks, and batch image count/byte caps before admitting visual attachments. `grep` uses a linear-time iterative wildcard matcher for globs/ignore rules, refuses non-regular explicit targets (such as FIFOs), and runs regex matching in a cancellable `worker_thread` (`plugins/flare/src/grep-worker.js`).
- **Endpoint trust & secret redaction:** mDNS discovery probes carry no credentials and filter unsafe/transition IPv6 addresses (NAT64, 6to4, Teredo, IPv4-mapped/translated). Switching to an unsaved server requires explicit confirmation (defaulting to Cancel) and pins safety screening / manual approval on untrusted endpoints. Child stderr, `/diag`, `/export`, and `dst update` redact tokens, headers, and URL credentials with linear-time regexes (`src/core/redact.ts`).
