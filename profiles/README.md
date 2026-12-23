# Reference dsh profiles

These are the profile configs used with `dsh-tui --target flare` and
`dsh-tui --target dsh-tui` (`dsh-tui` is the default target).

- `flare/` mounts `dsh-flare` (`../../packages/flare`) for the Flare
  continuation-gRPC provider, flare-code system prompt/workers, safety
  screening, loop guards, and 85% context-anchor compaction. It expects the
  home layer's model routing and the machine-local Flare endpoint in
  `cordis.patch.yml`.
- `dsh-tui/` is the base + `custom-web-plugin` profile, with
  `plugins/progress-updates.mjs` providing Freehand's `## Progress updates`
  block (`dsh-tui:progress`, order 3200).

The installed profiles live under `$DSH_HOME/profiles/<name>/`; copy the files
here there (keeping the machine-local link paths and endpoint current), or
install the package links with `dsh plugin --profile <name> add <path>`.
