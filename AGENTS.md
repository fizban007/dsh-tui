# AGENTS.md — `dsh-tui`

## What this repo is & goal

`dsh-tui` (CLI binaries `dsh-tui` and `dst`) is a fast, terminal-native Ink/React TUI, JSON-RPC bridge, and profile wrapper around the DeepSeek Harness (`dsh`). It runs against whichever `dsh` profile you select:

- **`dsh-tui`** — the core profile (`@deepseek-ai/dsh-base` + bundled bridge and progress updates).
- **`flare`** (`plugins/flare/`) — a first-class two-level coordinator profile with isolated copy-on-write `scout`, `audit`, and `modify` workers, live mDNS `/servers` switching, `/btw` side questions, and schema-constrained compaction.

The goal is a crisp, responsive, security-hardened terminal coding workflow—fullscreen and inline modes, git-backed `/rewind` checkpoints, `/diff`, `/export`, `/config`, `/theme`, `/servers`, `!` local shell, `Ctrl+G` `$EDITOR`, smart paste folding, prompt queueing (`Enter` steers, `Tab` queues), and `dsh-tui update` self-upgrades—while keeping core `src/` strictly profile-agnostic.

## Architecture seams & invariants

- **Strict core/profile isolation.** `src/core/` and `src/ui/` never import `src/profiles/*` or `plugins/flare/`, and never hardcode profile tool names, slash commands, or RPC verbs. Profile behavior plugs in through `ProfileExtension` seams (`src/profiles/flare/`, `src/profiles/dst/`), enforced by `test/profile-isolation.test.ts` and `test/import-cycles.test.ts`. `plugins/flare/` ships standalone and never imports from `src/`.
- **Capability-gated bridge.** Register and advertise bridge RPC methods and notifications only for Cordis services actually mounted in the active profile (`src/bridge/capabilities.ts`, `src/bridge/flare.ts`, `src/bridge/dst.ts`).
- **Fullscreen 1-row invariant & safe rendering.** Fullscreen paints exactly `viewportHeight` rows with zero embedded `\n` inside `RenderedLine` spans (`wrapParagraphs`, not `wrapSpans`), width-clamped and passed through `sanitizeRow` (`src/ui/text.ts`). Every `action: 'approval'` preview (core and profile) passes through `normalizeApprovalPreview` (`src/ui/chrome.ts`) to cap size and visibly escape control/bidi characters before sanitization so hidden escape payloads cannot slip past `v` full-command inspection.
- **Fail-closed git neutralisation.** Snapshots, restores, `/diff`, and Flare's `git check-ignore` must never run repository-controlled hooks, `core.fsmonitor`, `diff.external`, pagers, or `filter.*`/`diff.*` drivers. `src/state/checkpoints.ts` and `src/core/gitDiff.ts` share the `GIT_CONFIG_COUNT` neutraliser (scrubbing `GIT_CONFIG*`/`GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_EXTERNAL_DIFF`, listing with `LC_ALL=C` + `--null` + raw UTF-8 buffer checks, failing closed on error); `plugins/flare/src/workspaces.js` mirrors the neutraliser inline.
- **Non-obvious runtime gotchas:**
  - `@deepseek-ai/schemastery` schemas in `plugins/flare/` are invoked directly as functions (`AgentConfig({})`), not `.parse({})`.
  - Keep every regex in `src/core/redact.ts`, `src/commands/update.ts`, and `plugins/flare/src/discovery.js` linear-time `O(n)` (never nest `+` inside a `+`-delimited group; never let prose redaction cross `\n`/`\t`).
  - Mutating session actions (`submit`, `steer`, `set-config`, `/rewind`) gate on the re-entrant session-switch lock (`switchDepth`).
  - `probeTerminalTheme` (`src/ui/theme.ts`) sends `OSC 11 + DA1` and must hold raw mode until DA1 settles; `Ctrl+G` suspends Ink, detaches SGR mouse `stdin` listeners, and stops/re-arms the libuv read handle safely.
- **Content & release hygiene.** Never hardcode personal paths (`/home/...`), Tailscale/CGNAT IPs, or secrets in tracked files (`scripts/pack-release.mjs` enforces this on packaged assets). Keep `dist/`, `release/`, `*.tgz`, and scratch files out of git.

## Verification bar

Run these before committing any code change (invoke local `./node_modules/.bin/*` if `npm` cannot run in a sandbox):

```bash
npm run typecheck    # tsc -p tsconfig.json && tsc -p tsconfig.flare.json --noEmit
npm run build        # clean + tsconfig.build.json + node scripts/build-bridge.mjs
npx vitest run       # test/**/*.test.ts (hermetic even when DSH_TUI_UPDATE_REPO is set)
node --test plugins/flare/tests/*.test.mjs
```

Run `npm run pack:release` when changing packaging, `profiles/`, or release scripts (`node scripts/ci-smoke.mjs` runs in CI on Node 24).

## Orca orchestration workflow

This repo is developed and audited using Orca multi-agent orchestration (always invoke the CLI as `"${ORCA_CLI_COMMAND:-orca}"`; run `"${ORCA_CLI_COMMAND:-orca}" skills get orchestration` when you need full command syntax):

- **Dispatched workers** (prompt includes `Task` and `Dispatch` IDs):
  - Work strictly within the assigned scope, branch, and worktree. Commit cleanly when asked; never push or create/move git tags unless explicitly requested.
  - Report completion via `orchestration worker-done` (or `worker_done` summary) with the commit SHA, a short summary of changes, exact verification counts, and any caveats.
  - Escalate genuine blockers or ambiguous requirements via `ask` rather than guessing.
- **Adversarial / read-only reviews:** Run audits in an isolated child worktree or exported `/tmp` copy so the main checkout stays untouched; reproduce every finding with real code before reporting, and delete all scratch copies before finishing.
- **Flare CoW overlay workspaces (`dst -p flare`):** Always use **repo-relative paths** inside `modify` workers (`.` is the copy-on-write overlay mount; running `cd <absolute-repo-path>` reads/writes the real lowerdir outside the overlay). Keep `AGENTS.md` concise—Flare injects it into the system prompt on every turn under a 32 KiB shared ancestor budget.

## Deeper documentation (load on demand)

- `README.md` — when changing CLI flags, install/setup flows, keybindings, slash commands, or `dsh-tui update`.
- `docs/roadmap.md` — when planning features or updating Wave 1–4 status.
- `docs/foundation.md` — when checking M0–M4 architecture rationale and bridge/overlay design history.
- `docs/flare-parity.md` — when checking Flare profile parity against upstream `flare-code`.
- `plugins/flare/README.md` — when editing `llm-flare`, `flare-agent`, or `flare-compaction` plugin config or wire behavior.
- `profiles/README.md` — when changing `profiles/dsh-tui` or `profiles/flare` `cordis.patch.yml` assets installed by `dsh-tui setup`.
