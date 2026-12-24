# Repository Guidance (`dsh-tui`)

## Working with Flare specialists

- **Keep `modify` calls small and single-purpose.** For multi-part tasks spanning several features, subsystems, or more than ~3–4 files, split the work into sequential or disjoint parallel `modify` calls — roughly one cohesive feature/commit (~15–30 worker rounds) per call — rather than one monolithic `modify` call that risks hitting the round limit or losing trajectory detail.
- **Scout before modifying.** Gather file paths, line numbers, and design context with `scout` first so `modify` workers spend their budget editing and verifying rather than exploring.
- **Keep parallel `modify` calls file-disjoint.** Only run multiple `modify` calls in parallel when they touch separate files; otherwise run them sequentially so 3-way merge conflicts are avoided.

## Architecture invariants

- **Profile isolation:** `src/ui/` and `src/core/` must remain profile-agnostic. Never import from `src/profiles/flare/`, `src/profiles/dst/`, or `packages/flare/`, and never hardcode profile-specific tool names, slash commands, or RPC methods in core (enforced by `test/profile-isolation.test.ts`). Add profile-specific behavior behind `ProfileExtension` in `src/profiles/flare/` or `src/profiles/dst/`.
- **Bridge capability gating:** Only advertise and register bridge methods/notifications for Cordis services actually mounted in the active profile (`src/bridge/capabilities.ts`, `src/bridge/flare.ts`, `src/bridge/dst.ts`).
- **Fullscreen 1-row invariant:** Fullscreen mode renders exactly `viewportHeight` rows. Never emit embedded `\n` inside `RenderedLine` spans (use `wrapParagraphs`, not `wrapSpans`, for multi-line text), and always wrap or clamp every row to the available cell width.

## Verification

Run these checks before finishing code changes (in sandboxes where `pnpm` cannot reinstall, call local binaries directly):

```bash
./node_modules/.bin/tsc -p tsconfig.json --noEmit
./node_modules/.bin/tsc -p tsconfig.json && node scripts/build-bridge.mjs
./node_modules/.bin/vitest run
node --test packages/flare/tests/*.test.mjs
```

Commit clean, cohesive changes on `main`. Do not push unless explicitly asked.
