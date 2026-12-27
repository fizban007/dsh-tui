# dsh profiles

These are the source assets for the `flare` and `dsh-tui` profiles that
`dst -p flare` and `dst -p dsh-tui` (`dsh-tui` is the default profile)
run against.

`dst setup` installs working copies into `$DSH_HOME/profiles` (default
`~/.dsh/profiles`) — on a fresh machine that is all that is needed:

```sh
npm install -g ./dsh-tui-<version>.tgz
dst setup --flare-url http://<host>:8001
```

- `flare/` — `cordis.patch.yml` is the template `setup` copies into
  `~/.dsh/profiles/flare`. The profile mounts the bundled Flare plugins from
  `plugins/flare/` by absolute path (`llm-flare`, `flare-agent`,
  `flare-compaction`), which supply the continuation-gRPC provider, the
  flare-code system prompt and workers, safety screening, loop guards and 85%
  context-anchor compaction. The template expects the home layer's model
  routing and carries the machine-local Flare endpoint in `cordis.patch.yml`
  (`--flare-url` rewrites that row). Besides the DSH prompt/tool contributors
  flare-code replaces, it also disables the host plugins flare has no use for:
  the web provider group (`web`, `web-search-deepseek`, `web-deepseek-api`,
  `web-fetch-http`), the DeepSeek routes and auth providers (`llm-deepseek`,
  `llm-deepseek-account`, `deepseek-auth`, `cli-account`) and the empty
  `agent-preset-registry` — so `/model` lists only Flare models there.
- `dsh-tui/` — `plugins/progress-updates.mjs` provides a concise
  `## Progress updates` block (`dsh-tui:progress`, order 3200), mounted by path
  the same way over `@deepseek-ai/dsh-base`. The generated `cordis.patch.yml`
  also inserts the `mcp-manager` row (`@deepseek-ai/dsh-mcp-manager`, resolved
  from the installed `dsh` runtime) so `/mcp` can list configured servers.

In a dev checkout the profiles directory can also be linked directly so edits
take effect without copying:

```sh
ln -s "$PWD/profiles/flare" ~/.dsh/profiles/flare
ln -s "$PWD/profiles/dsh-tui" ~/.dsh/profiles/dsh-tui
```

`node_modules/` and `.plugin-manager/` are runtime state and ignored by git.
The Flare plugins themselves live in `plugins/flare/` with their dependencies
installed at the repo root (`pnpm install`, then `pnpm run test:flare`).
