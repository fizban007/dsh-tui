# AGENTS.md — `dsh-tui`

## What this repo is & goal

`dsh-tui` (primary CLI binary `dst`; `dsh-tui` alias also installed) is a fast, terminal-native Ink/React TUI, JSON-RPC bridge, and profile wrapper around the DeepSeek Harness (`dsh`). It exists to provide:

1. A personalized, security-hardened terminal UI for any `dsh` profile (`dsh-tui` default profile: slight customization based on `@deepseek-ai/dsh-base`).
2. A customizable, `flare-code`-compatible harness (`flare` profile in `plugins/flare/`) decoupled from the Flare monorepo, taking advantage of `dsh`'s Cordis plugin architecture as a modular substrate.

The target experience is a responsive coding workflow—fullscreen and inline modes, first-class headless automation (`dst exec` with JSON/NDJSON streaming and Flare native `--output-schema`/`--output-lark`), git-backed `/rewind` checkpoints with crash recovery, `/btw` read-only side questions on both profiles, `/diff`, `/export`, `/config`, `/theme`, `/servers`, `!` local shell, `Ctrl+G` `$EDITOR`, smart paste folding, prompt queueing (`Enter` steers, `Tab` queues), Flare `scout`/`audit`/`modify` workers (with `grep`, visual `image_pins`, and fixed-height live thinking previews), and `dst update` self-upgrades—while keeping core `src/` strictly profile-agnostic.

## Architecture seams & invariants

- **Strict core/profile isolation.** `src/core/` and `src/ui/` never import `src/profiles/dst/*` or `src/profiles/flare/*` (or `plugins/flare/`); they enter profile code only through `src/profiles/types.ts` and `src/profiles/resolve.ts`, and never hardcode profile tool names, slash commands, or RPC verbs. Profile behavior plugs in through the `ProfileExtension` seam (`src/profiles/flare/`, `src/profiles/dst/`, with shared `/btw` helpers in `src/profiles/btw.ts`), enforced by `test/profile-isolation.test.ts` and `test/import-cycles.test.ts`. `plugins/flare/` ships standalone and never imports from `src/`.
- **Capability-gated bridge.** Register and advertise bridge RPC methods and notifications only for Cordis services actually mounted in the active profile (`src/bridge/capabilities.ts`, `src/bridge/flare.ts`, `src/bridge/dst.ts`).
- **Fullscreen 1-row invariant & safe rendering.** Fullscreen paints exactly `viewportHeight` rows with zero embedded `\n` inside `RenderedLine` spans (`wrapParagraphs`, not `wrapSpans`), width-clamped and passed through `sanitizeRow` (`src/ui/text.ts`). Every `action: 'approval'` preview (core and profile) passes through `normalizeApprovalPreview` (`src/ui/chrome.ts`) to cap size and visibly escape control/bidi characters before sanitization so hidden escape payloads cannot slip past `v` full-command inspection.
- **Git environment neutralisation.** Snapshots, restores, `/diff`, and Flare's git helpers must scrub inherited `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_EXTERNAL_DIFF`/`GIT_CONFIG*`, set `GIT_NO_LAZY_FETCH=1`, `GIT_NO_REPLACE_OBJECTS=1`, `GIT_TERMINAL_PROMPT=0`, and apply fixed `BASE_NEUTRAL_CONFIG` (`core.fsmonitor=false`, `diff.external=`, `core.pager=cat`, `core.hooksPath=/dev/null`, `core.sparseCheckout=false`) via `GIT_CONFIG_COUNT` (plus `--no-ext-diff --no-textconv` on `/diff`).
- **Non-obvious runtime gotchas:**
  - `@deepseek-ai/schemastery` schemas in `plugins/flare/` are invoked directly as functions (`AgentConfig({})`), not `.parse({})`.
  - Keep every regex in `src/core/redact.ts`, `src/commands/update.ts`, and `plugins/flare/src/discovery.js` linear-time `O(n)` (never nest `+` inside a `+`-delimited group; never let prose redaction cross `\n`/`\t`). `grep` globs/ignore rules use an iterative linear matcher and run regex matching inside `plugins/flare/src/grep-worker.js` (`execArgv: []`) for immediate `AbortSignal` cancellation.
  - Mutating session actions (`submit`, `steer`, `set-config`, `/rewind`) gate on the re-entrant session-switch lock (`switchDepth`).
  - `probeTerminalTheme` (`src/ui/theme.ts`) sends `OSC 11 + DA1` and must hold raw mode until DA1 settles; `Ctrl+G` suspends Ink, detaches SGR mouse `stdin` listeners, stops/re-arms the libuv read handle safely, and parks on shutdown so Ink's `endSuspend` never repaints onto the shell.
- **Public & release hygiene.** Never commit machine-local paths (`/home/<user>/`), overlay-mesh/CGNAT addresses, or credentials (`test/public-hygiene.test.ts` and `scripts/pack-release.mjs` enforce generic structural checks across all tracked files and packaged tarballs). Keep `dist/`, `release/`, `*.tgz`, and scratch files out of git.

## Verification bar

Run these before committing any code change (invoke local `./node_modules/.bin/*` if `npm` cannot run in a sandbox):

```bash
npm run typecheck    # tsc -p tsconfig.json && tsc -p tsconfig.flare.json --noEmit
npm run build        # clean + tsconfig.build.json + node scripts/build-bridge.mjs
npx vitest run       # test/**/*.test.ts (hermetic even when DSH_TUI_UPDATE_REPO is set)
node --test plugins/flare/tests/*.test.mjs
```

Run `npm run pack:release` when changing packaging, `profiles/`, or release scripts (`node scripts/ci-smoke.mjs` runs in CI on Node 24).

## Contributing

- Keep changes focused, preserve core/profile isolation, and pair bug fixes or new behavior with targeted regression tests.
- Follow Apache-2.0 licensing (`LICENSE` and `NOTICE`; preserve third-party notices for NVIDIA `hyperflare-inference` and Microsoft `FreeHand`).
- Avoid adding external runtime dependencies unless strictly justified; `plugins/flare/` should remain lightweight and self-contained.
- Run the full verification bar above before opening a PR; keep commits clean and descriptive.

## Orca orchestration workflow

This repo is also developed and audited with Orca multi-agent orchestration (invoke the CLI as `"${ORCA_CLI_COMMAND:-orca}"`; run `"${ORCA_CLI_COMMAND:-orca}" skills get orchestration` for full command syntax):

- **Dispatched workers** (prompt includes `Task` and `Dispatch` IDs):
  - Work strictly within the assigned scope, branch, and worktree. Commit cleanly when asked; never push or create/move git tags unless explicitly requested.
  - Report completion via `orchestration worker-done` (or `worker_done` summary) with the commit SHA, short summary, exact verification counts, and caveats.
  - Escalate genuine blockers or ambiguous requirements via `ask` rather than guessing.
- **Adversarial / read-only reviews:** Run audits in an isolated child worktree or exported `/tmp` copy so the main checkout stays untouched; reproduce every finding with real code before reporting, and delete all scratch copies before finishing.
- **Flare CoW overlay workspaces (`dst -p flare`):** Always use **repo-relative paths** inside `modify` workers (`.` is the copy-on-write overlay mount; `cd <absolute-repo-path>` escapes into the unmodified lowerdir). Remember parallel `modify` drops gitignored `dist/`, so run `npm run build` in a final single step if a linked checkout needs `dist/cli.js` live. Keep `AGENTS.md` concise—Flare injects it into the system prompt on every turn under a 32 KiB shared ancestor budget.

## Deeper documentation (load on demand)

- `README.md` — CLI flags, install/setup flows, keybindings, slash commands, config, and `dst update`.
- `docs/architecture.md` — attachment overlay, bridge verbs, profile isolation seam, rendering invariants, and security/checkpoint model.
- `plugins/flare/README.md` — installing and configuring `llm-flare`, `flare-agent`, and `flare-compaction`.
- `profiles/README.md` — the `dsh-tui` and `flare` profile templates installed by `dst setup`.
