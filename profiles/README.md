# dsh profiles

These are the source configs for the `flare` and `dsh-tui` profiles, used with
`dsh-tui -p flare` and `dsh-tui -p dsh-tui` (`dsh-tui` is the default target).

- `flare/` mounts `dsh-flare` (`../../packages/flare`) for the Flare
  continuation-gRPC provider, flare-code system prompt/workers, safety
  screening, loop guards, and 85% context-anchor compaction. It expects the
  home layer's model routing and the machine-local Flare endpoint in
  `cordis.patch.yml`.
- `dsh-tui/` is the base + `custom-web-plugin` profile, with
  `plugins/progress-updates.mjs` providing Freehand's `## Progress updates`
  block (`dsh-tui:progress`, order 3200).

The profiles live here and are linked into dsh's profile directory, so edits
take effect without copying:

```sh
ln -s "$PWD/profiles/flare" ~/.dsh/profiles/flare
ln -s "$PWD/profiles/dsh-tui" ~/.dsh/profiles/dsh-tui
(cd profiles/flare && pnpm install)
(cd profiles/dsh-tui && pnpm install)
```

`pnpm install` resolves the linked package dependencies and writes each
profile's `pnpm-lock.yaml`; `node_modules/` and `.plugin-manager/` are runtime
state and ignored by git. The profile `package.json` links, the
`progress-updates.mjs` plugin path, the Flare endpoint, and the flare HMR root
in `cordis.patch.yml` are machine-local absolute paths; update them if the
checkout or plugin locations move. `packages/flare` is a workspace package at
the repo root, so `pnpm install` there installs its test dependencies
(`pnpm run test:flare`).
