# Flare plugin (`plugins/flare/`)

A DSH Host provider and agent profile plugin for a local Flare server over its
`flare.continuations.v1.ContinuationService` instead of the OpenAI-compatible
HTTP routes. One DSH session keeps one server-side continuation; tool-result
turns and `scout`/`audit`/`modify` worker forks extend the exact served prefix,
and the DSH session log remains the authoritative transcript.

Three rows are mounted from this directory:

- `llm-flare` (`plugins/flare/index.js`) registers the `flare` provider route and
  provides the shared `flare` service.
- `flare-agent` (`plugins/flare/agent.js`) is the optional Flare Code agent
  migration: flare-code's trunk system prompt plus `AGENTS.md` composition and
  the `scout`/`audit`/`modify` forked worker system. It starts disabled; a
  profile enables it and disables the DSH tools/prompt contributors it replaces.
- `flare-compaction` (`plugins/flare/compaction.js`) is flare-code's 85%
  context-anchor compaction backend, also shipped disabled until a profile
  enables it.

## Install and configure

```sh
dst setup --flare-url http://192.0.2.10:8001
```

`dst setup` writes `~/.dsh/profiles/flare` with these three plugins
inserted by absolute path (`llm-flare` → `index.js`, `flare-agent` →
`agent.js`, `flare-compaction` → `compaction.js`); a dev checkout can also
insert the same paths by hand.

Point the adapter at the server and select flare-code's fixed catalog:

```yaml
- id: llm-flare
  config:
    baseURL: http://192.0.2.10:8001
    catalog: flare   # 'dsh' (default) maps request tools; 'flare' declares flare-code's full worker catalog
- id: flare-agent
  disabled: false
```

Config fields for `llm-flare`:

| Field | Default | Meaning |
| --- | --- | --- |
| `provider` | `flare` | DSH provider route id |
| `baseURL` | `http://127.0.0.1:8001` | Flare listener; `https://` selects TLS |
| `apiKey` | — | literal bearer token, if the server requires one |
| `apiKeyEnv` | `FLARE_API_KEY` | environment fallback for the bearer token |
| `timeoutMs` | `120000` | deadline for unary capability/continuation RPCs |
| `catalog` | `dsh` | `dsh` sends the request's DSH tool schemas; `flare` declares flare-code's full immutable catalog once at token 0 and restricts main-thread turns to the visible DSH tools |
| `followMaxConcurrency` | `true` | Size the host agent loop's parallel tool-call budget from the server's `max_concurrency` |
| `retireTrunkOnSessionClose` | `false` | Delete the session's residual trunk continuation when the agent is disposed (off by default, matching flare-code): keeping it lets a resumed session reuse the continuation, deleting it keeps O(1) live trunk records per session at the cost of one full re-prefill on the next resumed turn |

`/servers` discovery probes the active endpoint (`currentUrl`) and explicitly saved
endpoints with `apiKey`/`apiKeyEnv` when one is configured. Candidates advertised
only through mDNS are probed credential-free (`noAuth`), never receiving
`apiKey`, `apiKeyEnv`, or a `FLARE_API_KEY` environment fallback, and discovery
results never include the key.

Config fields for `flare-agent`:

| Field | Default | Meaning |
| --- | --- | --- |
| `systemPrompt` | `''` | Override for flare-code's `DEFAULT_MAIN_SYSTEM_PROMPT` |
| `loadAgentsMd` | `true` | Append repository `AGENTS.md` guidance composed from the session working directory and ancestors |
| `screenReadOnly` | `false` | Screen read-only worker actions (an out-of-repo `read`) through SystemOne too. Off by default: a read-only action never prompts for approval. **Divergence from flare-code**, which screens external reads |

Models are discovered from `GetCapabilities` (`served_names`, then the canonical
`model_id`). The loaded model, reasoning-effort ladder, context length, vision
support, and strict-tool capability all come from the server.

Concurrency does too. With `followMaxConcurrency` on (the default), every fresh
`GetCapabilities` read — including the cache warm-up at plugin start — writes
the server's `max_concurrency` into the agent loop's volatile
`maxParallelToolCalls` config (`plugins/flare/src/budget.js`), so a batch of
`scout`/`audit`/`modify` forks fans out to the server's own ceiling the way
flare-code does, with no hardcoded `agent-loop` row in the profile patch. The
loop reads that field once per tool batch, so the update is live-only: no
profile-patch rewrite and no loader reconcile. A profile with no agent loop, a
server that is offline, or a non-positive `max_concurrency` all leave the
profile's own budget untouched; set `followMaxConcurrency: false` to keep a
fixed budget of your own.

To make Flare the default in a profile without changing other profiles, disable
the base `agent-default-model` row and mount a profile-local one:

```yaml
- id: agent-default-model
  disabled: true
- insert:
    - id: flare-agent-default-model
      name: '@deepseek-ai/dsh-agent-default-model'
      config:
        provider: flare
        model: local-model
```

## Flare Code system prompt and workers

`flare-agent` installs a `complete: true` system-prompt section containing
flare-code's `DEFAULT_MAIN_SYSTEM_PROMPT` — tuned for the small-chunk routing
wave: Shared context aims for `<=400` chars (hard cap 1200), one focused
`scout`/`audit` wave (32-round cap) precedes `modify`, each `modify` is a
checkpointed self-contained chunk well under half its 128-round budget, and
sequential small chunks are preferred unless edits are strictly disjoint — plus the
repository `AGENTS.md` composition from
`flare-code/src/agents_md.rs` (root plus up to 8 ancestors, ordered outermost
first, 32 KiB shared byte budget). Each on-disk candidate is confined to the
Git worktree (or to its owning ancestor directory outside a worktree), rejects
paths through `.git` metadata (including aliases), skips non-regular files such
as FIFOs, deduplicates resolved targets, and is read through one descriptor
capped at the remaining budget + 1 byte. Discovery runs live from the working
tree on every prompt build, so `/rewind` — which restores the working tree
before entering the child session — sees the restored `AGENTS.md`. The profile should suppress other DSH prompt
and tool contributors so message 0 is stable; the `flare` profile patch does
this with `includeHarnessIdentity: false`, `includeRuntimeContext: false`, and
disabled `agent-instructions`, `working-directory-context`, skill, plan, and
built-in tool rows.

`progressUpdates` is on by default: `flare-agent` inserts its `## Progress
updates` block between the core operating rules and the `Specialists:` section.
The block is written for Flare's two-level loop — a progress update is a brief
(1-2 sentence) user-facing status message between `scout`, `audit`, and
`modify` dispatches on a multi-step task, stating what the previous worker
found or changed and what the next dispatch will do. Set
`progressUpdates: false` on `flare-agent` to omit the block and match
flare-code's prompt exactly.

Worker system/user prompts mirror the small-chunk rules: `modify` carries
**Chunk discipline** (one self-contained milestone, fastest focused check,
`finish(success: true, ...)` promptly; target under ~40 rounds, checkpoint by
~60 rounds inside the 128-round budget), `scout`/`audit` target `<=20` rounds
under a 32-round hard cap, and `/btw` asks for a quick `<=20`-round side answer.

With `catalog: flare`, the adapter declares flare-code's immutable 9-tool
(10-tool on vision cores) catalog once on continuation creation and mirrors
flare-code's grammar-only `TOOL_CHOICE_ALLOWED` subsetting when both
`strict_tools` and `speculative_grammar_delivery` are advertised. The main
thread registers only `scout`, `audit`, and `modify`:

- `scout(question)` and `audit(question)` fork the live trunk continuation
  read-only. Workers can call `read`, `grep`, `view_image`, `shell`, and
  `finish`.
- `modify(task)` forks the live trunk continuation in an isolated
  overlayfs copy-on-write workspace. Workers can call `read`, `grep`,
  `view_image`, `edit`, `write`, `shell`, and `finish`. A successful worker applies its
  upper layer to the repository; parallel modify workers in one assistant turn
  three-way merge overlapping text edits and write conflict markers through
  `git merge-file`; failed or cancelled workers roll back without touching the
  repository.
- **Staged `Esc` and steering:** the first `Esc` while a worker tool is running
  (`shell`, `grep`, …) interrupts only that tool — its child is killed, the worker
  returns an `is_error` tool result, and its copy-on-write overlay survives for the
  next round. A second `Esc` (or `Esc` while no worker tool is running) stops the
  whole turn and discards the overlay as before. A trunk steer (`session/steer`,
  Enter while busy) is still delivered to the main agent and is also queued to active
  workers, where it is appended to the next tool result as `[User steer]: …` (or to
  the eager single-shell `Append` stream) so the Helios continuation prefix stays
  exact.
- **One apply engine for single and parallel modify:** `OverlayWorkspace.applyToRepo()`
  runs the change set through the same `mergeModifyWorkspaces` core the parallel merge
  uses (with the workspace as its single sibling) and walks the raw upper layer only for
  what the change set leaves out — gitignored outputs, build caches, `.git/` internals
  and always-ignored trees (Round-4 structural unification). The destination is
  therefore revalidated the same way in both paths before anything is replaced or
  removed: a live symlink is never written through and an unexpected one is kept with the
  staged bytes preserved (`f.conflict`), symlink targets are compared with the recorded
  base so identical links converge while divergent ones keep the first target and
  preserve the other, an editor's deletion of a file the worker edited is reported as a
  delete-vs-edit conflict instead of being resurrected, a binary file (a NUL anywhere in
  base, live or worker, or bytes that are not valid UTF-8) is never given text markers — a
  missing `git merge-file` keeps the live file byte-for-byte and preserves the incoming
  bytes as `<path>.conflict` — a write onto a live file that shares its inode with another
  link (`nlink > 1`) goes through a sibling temp file and `rename`, so an unreported
  hardlinked backup keeps its bytes, and a content-only edit applies its
  mode as a delta from the recorded base so a live `chmod` survives. A mutation the
  filesystem refuses (`EACCES` from a `0555` parent on `unlink`, `symlink` or `writeFile`)
  is reported as a conflict naming the errno, with the incoming proposal preserved as a
  candidate, and the path is only listed in `modified_paths` once it actually landed; a
  candidate name the process may not write is skipped so allocation falls back to the flat
  root-level name, and a settlement that could not preserve (or threw) keeps its overlay
  workspace alive and discloses its path (Round-5 U14, U15, U16, U21). A staged directory
  that replaces a tracked leaf the workspace recorded in its base (`rm f && mkdir f` over
  a regular file or a symlink) is itself a change of the set, even when the new directory
  holds no children, so the sibling merge applies or conflicts the transition exactly as
  the single apply does: the replacement lands while the live entry is still the recorded
  base and an editor's later file is kept with a structural conflict (Round-5 U22).
  The repository's own
  `.git/index` is validated the same way instead of being copied blindly: when a worker
  staged inside its overlay (`git add a`) while the user staged in the repository
  (`git add b`), the live index is kept intact — `git show :b` still returning what was
  staged — the worker's index copy is preserved as `.git/index.conflict`, and a staging
  conflict is reported; an untouched live index takes the worker's staging as before
  (Round-5 U12).
- A path a worker removed with `shell` (`rm f`) stays writable: the deletion
  marker the overlay left in the upper layer — an overlayfs `0/0` whiteout or a
  `.wh.<name>` marker — is cleared before the write, and put back when the write
  fails, so a failed recreation keeps the deletion instead of resurrecting the
  repository's file (re-audit M07); the parent directories the write created
  (`f`, `f/sub` for `write('f/sub/<name>')` after `rm -rf f`) are removed again,
  deepest first and only while empty, before the marker goes back, so a failed
  write under a removed path never leaves an empty recreated directory to be
  applied (Round-3 R18). A directory recreated where a deleted one
  stood is marked opaque (the `user.overlay.opaque` attribute plus the
  `.wh..wh..opq` marker the merged-view readers understand), and the merged read
  view carries that opacity down every level beneath it: after
  `rm -rf d && mkdir -p d/sub && touch d/sub/new`, `read('d/sub/old')`, `grep`
  and `edit` all agree with the change set that `d/sub/old` is gone (re-audit
  M08).
- Merge conflicts are reported, never hidden. A **text** conflict keeps the
  merged file with `<<<<<<< ours` / `=======` / `>>>>>>> theirs` markers; a
  **binary** conflict (any side contains a NUL byte) never gets UTF-8 markers
  written into it — the sibling already in place (`ours`) stays untouched and the
  original bytes and the incoming candidate are preserved beside it as
  `<path>.base` and `<path>.theirs`. A candidate name never overwrites a file that
  is already there: a taken name gets a numbered suffix (`<path>.base.1`, `.2`, …,
  created with an exclusive open) and `candidates` lists the names actually
  written. Sibling edits that reach identical bytes are
  not conflicts at all. `mergeModifyWorkspaces` returns structured
  `conflicts` (`{ rel, kind: 'text'|'binary', reason, candidates, conflictSpans? }`) plus `owner`
  when the caller supplied owners — a worktree → owner map, which is what the
  batch passes; a conflict belongs to the incoming sibling whose change could not
  be applied. Text conflicts that write markers include 1-indexed
  `conflictSpans` (`{ startLine, endLine }`), rendered inline as
  `rel (L<start>-L<end>, ...) — reason`; the reporting worker auto-hydrates
  `±5` lines around every marker block (`hydrateConflictPins`) and appends the
  verbatim pins block to its Conflicts section, and `hydratePins` rejects
  binary/NUL content while clamping requested ends to EOF.
- **Structural conflicts** are decided before either sibling is applied. A
  proposed leaf — a regular file *or* a symlink — and a path beneath it (`f` and
  `f/child`) cannot both land, so the directory form owns the path, the leaf's
  bytes (or its link target) are preserved as `<path>.conflict` beside it, and
  both sides are reported as `kind: 'structural'` with their owners. A change
  whose ancestor changed type in the repository after the worker wrote beneath it
  — a regular file the user saved where the overlay staged a directory — is the
  same kind of conflict: the repository's entry is kept, the change is left out
  of `modified_paths`, and its incoming bytes are preserved at a flattened
  root-level candidate (`<path with / as ~>.conflict`) that needs no directory
  under the kept entry (re-audit H07). Ancestor entry kinds are recorded on the
  first write and, for the whole upper layer an overlay shell command left
  behind, plus in the batch's pre-batch snapshot (`captureBaseSnapshot`), and
  revalidated before every apply and merge, so a directory a shell command
  created (`mkdir f && echo A > f/child`) keeps a regular file the user later
  saved at `f` (Round-3 R11). Every shell record comes from a snapshot of the
  repository taken BEFORE the command runs — never re-sampled after it exits
  (Round-4 T09) — so an editor save made while the command was still running
  (`mkdir f && echo A > f/child && sleep`, with a regular `f` saved in the repo
  meanwhile) is a change to conflict with rather than the base the worker wrote
  from; the same pre-deletion snapshot is kept when a whiteout or `.wh.` marker
  records a removal, so a worker that removes `f` and later recreates it edited
  from the file that stood there at the removal, not from an editor save made in
  between (Round-4 T15). That snapshot is taken for writable workspaces only: a
  read-only one (`scout`, `audit`, `/btw`) never applies back, so it hashes
  nothing and records no base at all, and a writable walk honours the shell's
  `AbortSignal` and deadline at every entry and between read chunks — a
  gitignored file keeps its digest but not its bytes, so a huge ignored binary
  is hashed without being held in memory and a cancelled shell stops the walk
  where it stands (Round-5 U23).
  A sibling that reports after its batch flushed merges alone, so the paths the
  earlier settlement already landed take part in the same rule: a landed `f` and a
  late `f/child` (or the reverse) is a structural conflict with the directory form
  owning the path, the lost leaf preserved as a candidate, and both sides reported
  — the batch coordinator carries those landed paths and owners in its per-key
  settled record (`meta.landed`, re-audit H08). The owner is per path, not per
  settlement: a merge returns `modified_path_owners` (and the single-workspace
  apply wrapper supplies the same map for its one owner), and the batcher copies
  it into `landed` path by path, so after a two-worker flush (`A` wrote `f`, `B`
  wrote `g`) a late `C(g/child)` names `B` as the owner of `g` instead of
  attributing every landed path to the last joiner (Round-3 R16).
  Two siblings proposing the **same path** as incompatible entry kinds — one a
  regular file, one a symlink — are a structural conflict in either merge order
  (Round-3 R13): the regular file owns the path, the symlink proposal never lands
  there, both proposals (the file's bytes and the link's target text) are preserved
  as candidates, and both owners are reported. A regular-file write replaces a
  symlink standing at its destination instead of following it, so a sibling's link
  target is never written through unreported.
  The destination's own entry kind is part of the recorded base too (Round-3 R12):
  each path's first copy-up records whether the repository held a file, a
  symlink, a directory or nothing, so a directory the editor created at a staged
  path (`f` saved as a directory holding `f/saved.txt` while the worker staged a
  regular file or a symlink `f`) is kept intact — the single apply and the merge
  both report it as a structural conflict and preserve the staged bytes (or link
  target) as `f.conflict` instead of `rm -rf`'ing it — while a directory the
  workspace itself replaced (`rm -r d && touch d`, a directory in the recorded
  base) still lands. The single apply also three-way merges a file the editor
  edited after the worker copied it up against the recorded base bytes
  (`git merge-file`), writing conflict markers with a `text` conflict record when
  both sides changed the same lines, and keeps the editor's file with a
  `<path>.conflict` candidate when the merge tool is unavailable.
  A deleted subtree — the whole-directory deletion an opaque re-created directory
  (`rm -rf d && mkdir d`) or a whiteout puts in the change set — is compared
  against every sibling path that lives beneath it (in the merge, or landed by an
  earlier settlement) before anything is written. Its apply is a recursive `rm`,
  so it would take a sibling's addition or edit with it; when a sibling still
  lives beneath it the deletion is not applied, the subtree stays in the
  repository, the sibling's version lands at its own path, and both participants
  are reported as `kind: 'structural'` (re-audit H10); and the deletion is bounded
  by the *deletion scope* captured when the overlay removed or re-created the tree
  (`OverlayWorkspace.deletionScopes`): what stood there then and is unchanged since
  is deleted, while a file the editor added or changed under it afterwards is kept
  and reported as a structural conflict of the sibling whose removal it survived,
  in the single apply and the merge alike (Round-3 R14). Ignored untracked descendants
  inside a skipped always-ignored tree (`__pycache__`, `.venv`, `target`, `node_modules`)
  or matched by repository ignore rules are removed raw with the deleted directory instead of
  being reported as host additions, while force-added tracked files stay protected.
  The same scope governs a directory replaced by a leaf (`rm -rf f && echo A > f`,
  `rm -rf f && ln -s t f`): the subtree is captured when the overlay stages the leaf (`OverlayWorkspace.
  replacedDirectoryState`), so the replacement lands only while the live subtree is
  exactly what the worker removed — an entry the editor added or changed under it
  keeps the directory and the incoming leaf (or link target) is preserved beside it
  (Round-4 T12). An obstruction a worker writes beneath is validated by content as
  well as kind: `rm f && mkdir f && echo A > f/child` over a file the editor has
  since changed to different bytes keeps the edited file and preserves the child as
  a flattened candidate, and an empty staged directory never deletes a file the
  editor saved at its path (Round-4 T13).
  A candidate name is reserved against the siblings' own proposals: every path a
  sibling proposes and every directory prefix a proposal needs is claimed before
  any candidate is allocated, so a third sibling writing `f.conflict/nested` (or
  `f.conflict` itself) cannot turn the `f` conflict's `f.conflict` candidate into a
  directory or overwrite it — the copy takes the next free suffixed name
  (`f.conflict.1`), or the flattened root-level name when a sibling's leaf claims
  that whole family. Every candidate a conflict reports is verified to exist after
  apply; one a change still displaced is rewritten and renamed in its record
  (re-audit H11). A candidate only ever preserves a copy, so it destroys nothing:
  its parent directories are created without replacing anything, and when a live
  file or symlink stands where a directory would have to go (`f` saved while the
  batch staged `f/g`) the copy falls back to the flat `f~g.conflict` name at the
  repository root, leaving `f` untouched (Round-3 R10). A leaf longer than one
  repository path component is bounded (the stem is truncated and a short hash
  kept, `.conflict` preserved), and once `.conflict.1`…`.conflict.100` are all
  taken a bounded unique name (`<name>.conflict.u<hex>`) is allocated; a conflict
  whose content could not be preserved at all says so explicitly instead of
  naming "a candidate" (Round-3 R17).
- Conflicts are reported on the worker that owns them (`src/conflicts.js`). Only
  the last sibling to join awaits the merge, so its `modify` tool result carries a
  `Conflicts (N):` section for **its own** conflicts and reports `success: false`
  — and a lone `Sibling conflicts (N):` section, each line `(owner: modify(<task>))`,
  for files other workers in the batch could not merge, which does *not* fail it
  (its own change applied). Conflicts owned by a sibling that already reported
  `success: true`, and any conflict settled with no awaiting caller (turn end,
  deadline, dispose), are reported through the session notice channel naming the
  owner. The TUI lane shows the own block in red (`merge conflicts` status) and
  the sibling block in warn colour with the owning worker; preserved candidate
  files are part of `modified_paths`, so they reach touched-file tracking too.
- Parallel `modify` workers settle as one batch (`src/batch.js`), keyed by the
  session and trunk continuation: a single accepted worktree is applied, several
  are merged, and **only the last joiner waits** for the apply/merge — earlier
  joiners return as soon as their own result is known, so a batch never holds a
  tool-call slot waiting for a sibling that cannot be scheduled yet (which
  deadlocked whenever the concurrency budget was smaller than the number of
  `modify` calls in the turn). Every dispatched modify worker is counted exactly
  once, including siblings that fail before the worker can report (a bad
  assignment, a capabilities failure, a double report from a worker whose
  `onModifyResult` threw), and a batch that never sees all its expected siblings
  still completes at a deadline (`MODIFY_BATCH_DEADLINE_MS`, 30 s) or when the
  session disposes, applying whatever was accepted.
  The deadline is a **backstop for a sibling that never reports, never a runtime
  budget for the batch**: it only runs while no dispatched sibling is executing.
  The batch is **counted at dispatch** (`arm()`), which names the dispatched
  `callId` and so pauses the timer while that sibling runs; a sibling that starts
  later (a concurrency slot freeing up) clears a pending timer again. Two `modify`
  workers running for minutes therefore settle together through the 3-way merge
  instead of timing out under themselves and landing one worktree each. A sibling DSH never
  dispatches (a denied approval, a policy refusal, an abort before dispatch) is
  counted from the `tool/result` DSH records for it: `agent.js` joins every
  `modify` call of the step from its `tool/result`, and joins are idempotent per
  call id, so the batch settles as soon as the step's last call does. The next
  model request for the session (`agent/request`) waits on `whenSettled()`, so
  the model never reads the repository while a batch it was told about is still
  landing. A `turn/end` still flushes a session's pending batches as a backstop
  (`flushPrefix`). A flush with no awaiting sibling is reported through
  `onLateSettled({ applied, error, missing })` instead of being discarded;
  `agent.js` turns that into a `phase: 'notice'` worker-progress event that the TUI
  renders as a transcript notice (`missing` is how many expected siblings never
  reported). A straggler that reports *after* a settled parallel batch has its
  worktree merged on its own instead of applied raw (also reported as late), so it
  can never overwrite what its siblings already landed; a straggler of a
  single-sibling batch is still applied on its own. An early joiner's result carries
  `BATCH_QUEUED_NOTE`: its change is merged with its siblings' before the next
  step, and a conflict it causes is listed on the sibling that finished last.
  A worker that joins a batch hands its worktree to it: the batch disposes every
  worktree it holds once the apply/merge settles, because an early joiner returns
  (and would otherwise delete its upper layer) before the merge reads it.
- Change accounting mirrors flare-code's `collect_changes`:
  `OverlayWorkspace.changedFiles()` skips the always-ignored directories
  (`.git`, `node_modules`, `target`, `.venv`, `__pycache__` — by directory, so a
  tracked *file* of that name keeps its change, whether it is edited, deleted or
  created fresh, and a deletion counts unless the deleted entry was an ignored
  directory) plus anything the repository ignores — one batched
  `git check-ignore -z --stdin` per call, index-aware so a tracked file a
  `.gitignore` pattern matches still counts, with the user's global excludes
  file disabled to match `load_repo_gitignores` (`.git_ignore(true)`,
  `.git_exclude(true)`, `.git_global(false)`); without git it falls back to the
  always-ignored directory names. `.git` path checks cover trailing dots/spaces,
  NTFS `:stream` suffixes and the `git~1` short alias. Build output and dependency churn therefore
  stay out of the `Changed files (N, +A -R)` summary, `modified_paths`, and the
  parallel merge. A single accepted modify still applies its upper layer raw,
  exactly like upstream flare-code's `apply_accepted_overlay` (gitignored
  outputs and build caches included, with ignored symlinks, whiteouts, opaque
  directories, mtime preservation and hardlink detachment handled like
  upstream) — except for `.git` internals, which are best-effort:
  a loose object the repository already has is left alone (objects are
  content-addressed, and git writes them `0444`, so copying over one raised
  EACCES and aborted the whole apply), and any other `.git` path that cannot be
  written (`EACCES`/`EPERM`/`EEXIST`/`EROFS`) is skipped instead of failing the
  accepted change. A working-tree file that cannot be copied still throws.
  Python bytecode is not special-cased by the raw walk: the worker shell exports
  `PYTHONDONTWRITEBYTECODE=1` by default to prevent ordinary import churn (a
  command may override it), while explicit `PYTHONDONTWRITEBYTECODE=0` imports
  and `py_compile` outputs are not: `__pycache__/` trees and gitignored
  standalone `.pyc`/`.pyo` files land raw on a single apply and are discarded
  by the parallel merge like any other ignored output. A git-tracked file
  inside such a tree still lands through the change set.
- Worker tool calls stay on their forked continuation, passing tool results
  back as `ROLE_TOOL` deltas. A `modify` worker defaults to the **128-round
  cap** — a deliberate backstop for a worker making endlessly *different*
  calls, which no guard ever catches — while `scout`, `audit`, and `/btw`
  default to a **32-round cap**; an explicit `maxRounds` overrides either
  default and `maxRounds: Infinity` removes the cap. A `modify` worker gets one
  soft nudge at round 64 (or half an explicit smaller budget) to stop expanding
  scope, verify the smallest coherent slice, and call `finish(success: true,
  ...)` so its overlay commits (remaining work can continue in a follow-up
  `modify`); two rounds before the cap every worker is nudged once to call
  `finish` itself. Hitting the cap is not a rollback: a
  `modify` worker's completed work is applied and reported through the normal
  accepted-change path (diff, `Changed files`, conflicts, batch join) while
  the result still opens with `success: false` and a summary saying the
  partial work is in the repository, so the trunk continues from it instead
  of redoing it; `read`/`write`/`shell` failures and cancellation still roll
  back with nothing written. The fork uses `require_exact_prefix` on the
  first round when anchored to a parent transcript, matching flare-code.
  Temporary worker continuations are deleted after the worker completes (or aborts or
  fails) with `evict_prefix_cache: true` and an `evict_stop_continuation_id` boundary:
  intermediate advances stop at the successor continuation that continues the branch,
  discarded `Append` forks stop at the continuation they forked from, and final teardown
  stops at the trunk continuation (or rebuilt `/btw` root) the worker forked from. Helios
  therefore evicts only the worker branch's unpinned VRAM pages while the shared trunk
  prefix stays cached (flare-code #1358).
- A `/btw` fork's first delta answers every main-thread call the continuation ends
  on (the recorded result, or an ignore directive while the call is still
  running), then replays whatever the trunk wrote after that continuation — the
  user text of a turn it has not continued yet included — then the side question.
  A rebuilt root (the server no longer holds the parent continuation) is minted
  through the last assistant message, so its delta carries the same results,
  stand-ins and trailing text in that order (re-audit M09). Trailing messages are
  mapped by the trunk adapter's own message mapping when the service has one, so
  a trailing tool result and user message reach the fork with the real tool name
  and `image_url` parts instead of an `[image]` placeholder (re-audit M10). The
  call-id→tool-name map is taken from the same transcript snapshot that produced
  the anchor or minted the root, and a rebuild replaces the mapping's seed with
  its own snapshot, so a `modify`/`scout`/`audit` result the trunk wrote while the
  fork was in flight is replayed under its real tool name (Round-3 R19).
- Every worker call — `scout`, `audit`, `modify` and `/btw` — also leaves one
  compact `plugin:flare/worker` record in the parent DSH session log
  (`src/worker-log.js`): the task, outcome (`succeeded` / `failed` /
  `round-limit` / `loop-detected` / `cancelled`), rounds and budget, a bounded
  tail of up to 64 tool/nudge steps, the files a `modify` worker changed
  (grouped `created` / `modified` / `deleted`, capped at 64) and its conflict
  paths. The record is an `ignorable` plugin record, so it never enters the
  model-visible transcript and a reader that does not know the type keeps and
  skips it — but it rides along with fork and resume, which is what lets a
  replayed session show what its workers did. Persistence is best-effort: it
  resolves `appendPluginRecord` from the host's own copy of
  `@deepseek-ai/dsh-session-store` (a repo-local copy would be a different
  `Session` class and lose its private fields) and swallows every failure, so a
  host without the store or a stub session can never fail a worker call.
- `read` / `edit` / `write` map directly to the overlay upper layer; `read`
  also accepts an exact canonical shell spill-log path registered by this
  workspace's own `shell` calls, in both read-only and modify workspaces
  (`O_NOFOLLOW` + `fstat.isFile`, normal line/offset/size limits). Unregistered
  paths in the spill directory or workspace temp tree are rejected, and
  `edit` / `write` reject spill paths (and out-of-repo paths without an
  authorizer) so spill logs stay read-only. `shell` runs inside an unprivileged
  user-namespace mount namespace. A modify shell mounts its merged overlay
  directly over the repository root (so both relative and absolute repository
  paths see worker edits and `pwd` reports the real repository path), retries
  transient overlay `EBUSY`, and unmounts on exit after saving the real mount
  paths before argument shifting. A read-only (`scout`/`audit`) shell binds the
  source tree and remounts it read-only (`mount --bind` + `remount,ro,bind`), so
  source writes fail with `Read-only file system`/EROFS, while a top-level
  `target/` gets a per-worker writable overlay (or `CARGO_TARGET_DIR` defaults to a per-worker `cargo-target/` when
  absent). Shells prefer `bash` when available and fall back to `/bin/sh`, set
  `TERM=xterm-256color`, `PAGER=cat`, `GIT_OPTIONAL_LOCKS=0`, and
  `PYTHONDONTWRITEBYTECODE=1`, and reject a missing or non-directory `cwd`
  before authorizing or spawning.
- Shell output keeps at most a 24 KiB ANSI-stripped head (UTF-8 bytes, never
  splitting a multi-byte character or CSI escape) plus an 8 KiB tail. Output
  past 24 KiB lazily creates a `0600` spill log in the private `0700`
  per-workspace `shell-spills/` temp directory, with a sanitized call-id and
  monotonic filename, raw output written from byte 0, and a 64 MiB disk-safety
  cap that appends a truncation notice instead of filling `/tmp` or failing the
  command. The footer reads `[... N bytes omitted, full log at <path> ...]`
  followed by the tail and `[exit code: N]`; create/write failures (ENOSPC,
  EACCES) degrade to the old `[N bytes omitted from shell output]` notice.
  Spill directories/files are removed when the workspace is disposed, including
  on errors, timeouts and cancellation.
- Worker `finish` payloads are hydrated from disk: line `pins` become numbered
  `L<n>:` blocks, vision `image_pins` become image attachments, and modify
  results include a bounded unified diff plus auto-hydrated `±5`-line conflict
  context pins for marker-writing conflicts.
- Single-shell worker calls stream only the ANSI-stripped 24 KiB head through
  `ContinuationService/Append` (`ephemeral_prefix_cache: true`), flushing
  pending head chunks with `flush_prefill: true` every 4 KiB or 250 ms (timer
  cleared on every flush/completion) and continuing from the appended
  continuation, matching flare-code's zero-decode background prefill path. The
  final `flush_prefill: false` chunk carries the exact unsent suffix plus the
  bounded footer/tail, `[exit code: N]`, read-only mission trailer and steer
  block, so concatenated Append text equals the fallback tool result
  byte-for-byte. An Append error/abort or head-prefix mismatch falls back to
  ordinary tool-result deltas and best-effort deletes any partially returned
  continuation id; other tools fall back to ordinary tool-result deltas.
- `/v1/systemone` safety screening ports `safety.rs`: every worker shell command
  and out-of-repo write is screened (threshold 0.85). Flagged actions
  route through DSH's `ctx.approval.request` service and fail closed when no
  answerer exists; `allowUnsafe` behaves like flare-code's `--allow-unsafe`.
  Invalid thresholds (non-number/NaN/`<= 0`/`> 1`) fail closed before any HTTP
  request, and the response body is streamed and capped at 64 KiB.
  Read-only actions are exempt by default: an out-of-repo `read` is allowed
  outright without screening or approval (`isReadOnlyAction` in
  `src/safety.js`). `view_image` is repo-confined before it reaches the
  authorizer, and `shell` is screened as a whole command because read-only-ness
  is a property of the command, not the tool. This **diverges from flare-code**,
  which screens external reads too, and it gives up the credential-read check in
  the `external_file_op` false criteria: `flare-agent.screenReadOnly: true` opts
  back into flare-code's behaviour.
  DSH's `danger-full-access` preset sets the approval policy to `never` (DSH
  itself rejects requests before dispatch), so the authorizer treats `never` as
  full access and auto-allows flagged worker actions. Under the `ask` policy,
  `dsh-tui` shows the approval modal with **Allow once**, **Allow for session**
  (via the bridge's `flare/allow-session` method, which grants the session in
  the flare service), and **Reject**.
  DSH's approval service throws `approval.request() outside an open turn` — its
  `approval/asked` + `approval/decided` audit pair must sit inside a turn — so a
  flagged `/btw` action (which runs with no turn open) used to fail closed. The
  authorizer now reads `ctx.get('agents').turnBoundaryOf(session)`; only a
  `/btw` run passes `allowIdleTurn: true`, for which a screened action is allowed
  instead of prompted when `openTurnStartSeq === null` (screening still runs).
  Every other worker — a scout/audit/modify that outlives its turn — fails closed
  with `no turn is open to ask for approval` rather than running unapproved, and
  a profile without an `agents` service keeps failing closed. Turn openness is
  read after screening, so a turn that closes while the screener is in flight is
  caught as well: the ordinary worker is denied with no prompt attempted, and a
  `/btw` run takes the idle allowance. The authorizer's `signal` is also passed into
  `approval.request`, so a pending modal is withdrawn on Esc or a `/btw` cancel
  rather than leaving the worker blocked.
- Worker progress events (`onProgress` → `dsh-tui/worker-progress`) are `start`,
  `round`, `tool` (name + argument summary), `output` (throttled shell stdout),
  `nudge` and `reasoning`. `reasoning` is the worker's own `reasoning_delta`
  stream, coalesced in `worker.js` (120 ms or 512 chars, always flushed before
  the next non-reasoning event of the round) so a host can label what the worker
  is thinking without one notification per token. The `text_delta` stream is
  never relayed, and both streams still feed the loop guard. A `nudge` event's
  `message` is always a non-empty string (`nudgeText`): a verdict carries its
  text in `message` or `reason`, and the literal `undefined` never reaches the
  wire — a host may still skip a nudge whose message is missing.
- Loop guards port `loop_guard.rs` and flare-code's worker progress guard:
  streaming substring, n-gram (at least 4 distinct alphanumeric characters),
  low-novelty (prefix trimming preserves completed clean sentences and lines),
  and tool-argument repetition detection with active-word streaming that avoids
  rescanning long unbroken tokens, with up to two restarts/nudges per turn, plus repeated-call,
  redundant-read, micro-read, no-op-shell, and read-only-write guards in
  workers. Trunk responses are buffered per attempt so a loop-broken attempt
  can restart cleanly without emitting duplicate chunks. Loop breaks carry
  clean reasoning across `continue_final_message` (when supported and at least
  64 characters) with `LoopBroken`/`keptReasoningChars` reporting. Session
  streams send explicit `CancelTurn` (`{ cancel: {} }`) on abort or early exit
  with a bounded 50 ms drain before forcing RPC cancellation. The trunk repeat
  guard denies the third consecutive identical tool-call round with a
  recoverable nudge and ends the turn with a warning on the fourth instead of
  dispatching the same calls again.
- 85% context-anchor compaction uses a `flare-compaction` (`plugins/flare/compaction.js`) backend
  (subclass of `dsh-compaction-basic`): when the last Flare `prompt_tokens /
  max_model_len` reaches `thresholdRatio` (configured 0.85), it asks the live
  continuation for flare-code's schema-constrained compaction handoff
  (`goal`, `completed_edits`, `open_issues`, grounded `touched_files`),
  replaces the history span with the DSH checkpoint, and lets the adapter
  rebuild a fresh anchored continuation. `/compact` and context-overflow
  recovery share the same DSH transaction/lock. The handoff answer is validated
  strictly before it can replace history: a blank `goal`, a non-string or blank
  `completed_edits`/`open_issues` item, or a `touched_files` entry missing its
  `note` or citing a path the session never touched makes the answer invalid, so
  it falls back to basic compaction instead of persisting an empty handoff. The
  `thresholdRatio` can be adjusted live from the TUI with `/compaction [0.50-0.95 | 50%-95%]`
  (or the capability-gated `flare/set-compaction-threshold` bridge verb); the
  `flare-compaction` engine validates the `0.50`–`0.95` range and updates the live config
  used by subsequent compaction checks. The
  same strictness holds for the basic fallback's own output after its wrapper is
  stripped (a Markdown fence in any case, the `Compacted session context:`
  label): a JSON-shaped answer — an object or array literal, a bare `null`, or a
  JSON-tagged fence anywhere in the text, even behind an introductory sentence —
  must satisfy the schema, while bracket-prefixed prose (`[parser] Fixed the
  lexer.`) and Markdown links stay prose; a summary that is only handoff headings
  (with or without colons), rules and labels is boilerplate. A valid handoff is
  validated and formatted as the same normalised payload, so one that arrived
  behind the label formats as a structured handoff instead of a duplicated header
  around raw JSON, while `rawOutput` keeps the model's own response verbatim.
- Workspace tool arguments are validated before dispatch: a missing or mistyped
  required string is a readable tool error and touches nothing. Name-like
  fields (`path`, `command`) reject whitespace-only values, `write.content` and
  `edit.replacement` accept an empty string, and the literal `edit.target` and
  regex `grep.pattern` accept any non-empty string, whitespace included — a tab
  is a valid thing to replace and a single space is a valid pattern.

Verification of the migration:

- Unit tests cover the system prompt/composition, catalog, worker fork loop,
  overlay workspace, and parallel merge (`node --test tests/*.test.mjs`).
- A live headless `dsh --profile flare` scout run used the exact 4,196-char
  system prompt (no DSH harness identity/runtime/tool guidance), exposed only
  `scout`/`audit`/`modify` as DSH tools, executed a read through the forked
  worker, and returned hydrated pins.
- A live `modify` run created and verified a file in the repository through an
  isolated overlay workspace and returned its diff after safety/Append changes.
- A live scout shell run passed SystemOne screening on `wc -l`/`grep`/`awk`.
- A live two-turn run with a forced low threshold executed
  `compaction/start → compaction/summary → compaction/end`, produced a grounded
  flare-code handoff checkpoint, and answered the follow-up question from the
  compacted session (`cacheReadTokens: 0` on the rebuilt continuation).

## What the adapter itself does

- Maps DSH messages, tool calls, tool results, reasoning, and images to Flare's
  continuation messages.
- Sends only the delta after the continuation's anchor. `require_exact_prefix`
  is used for tool-result continuations (matching flare-code); a new user turn
  uses normal prefix-cache reuse because the chat template can introduce a
  one-token boundary difference.
- Persists the continuation id and fingerprints of the input, assistant
  content, tools, model, and reasoning effort in the assistant message's
  `replayState`. A resumed session reuses the continuation when the prefix and
  tools still match; otherwise it rebuilds from the DSH transcript.
- Opens its gRPC channel with 32 MiB send and receive message limits
  (`grpc.max_receive_message_length` / `grpc.max_send_message_length`),
  matching Flare's default `max_body_bytes` and upstream flare-code; the
  `@grpc/grpc-js` default 4 MiB receive limit would reject large capability or
  tool-call payloads a Flare server may send.
- Retires superseded trunk continuations, matching flare-code's trunk policy:
  the persisted per-turn leaves are kept (only the *replaced* ones go), the
  delete is a plain record delete with no prefix-cache eviction (the shared
  trunk prefix stays cached for every fork), and it happens only after the
  replacement continuation exists. Three sites: a rejected anchor's id once the
  fresh continuation is minted, the parent orphaned by a rebuild retry once the
  rebuilt one exists, and, only when asked, the session's residual leaf on `agent/disposed`
  (`retireTrunkOnSessionClose` defaults to `false` — like flare-code the leaf is
  kept, which saves the re-prefill a resumed session would otherwise pay on its
  first turn; `true` retires it and keeps O(1) live trunk records). A missing record
  (`not_found`) is swallowed, and a fork still naming an id — a worker's first
  round, `/btw`, or compaction — pins it, so the delete waits for the fork's
  last round to finish instead of aborting it. A server restart or LRU eviction
  is still handled by the same rebuild path. Ephemeral branches do evict their own
  VRAM pages with an `evict_stop_continuation_id` boundary: a superseded deferred-Lark
  draft stops at the trunk parent it forked from, a compaction summary fork stops at the
  pinned trunk parent, and `/btw` worker leaves stop at the trunk continuation (or the
  `/btw`-minted temporary root, which is itself retired afterwards as a plain record
  delete).

## Requirements and limits

- Flare must advertise `continuations-grpc` and be reachable from the DSH
  process. The wire contract is vendored at
  `proto/continuations.proto` from NVIDIA/hyperflare-inference (Apache-2.0).
- The `flare-agent` worker path requires Linux with unprivileged user
  namespaces and overlayfs (`unshare -Ur -m`); without them `modify` fails
  closed instead of mutating the repository.
- A Flare server serves one loaded model; switching DSH to another server model
  uses the same loaded model unless the server is reconfigured/restarted.
- The continuation's tool catalog is immutable. A DSH tool-set change triggers
  a rebuild.
- `speculative_grammar_delivery` must also be true before the adapter enables
  strict tools/ToolChoice allowlists, matching flare-code's speculative-decoding
  tradeoff. Without it, workers see the full catalog in the prompt and the
  worker loop rejects disallowed calls.
- The adapter needs the `attachments` service to send images.
- Runtime dependencies: `@grpc/grpc-js` and `@grpc/proto-loader`.

Remaining differences: worker internal transcripts are summarized into the
parent DSH tool result rather than persisted as child DSH sessions; DSH approval
itself exposes one-shot grants only (the TUI's **Allow for session** is a flare
session grant carried by `flare/allow-session`, and `danger-full-access`
auto-allows flagged actions); and the compaction checkpoint is framed by DSH's
`<compacted-summary>` wrapper around flare-code's handoff text.
