# Emacs TUI bridge (`@alex/dsh-emacs`)

A standalone, zero-dependency DSH Cordis bundle that lets Emacs discover and drive
interactive `dsh-tui` sessions. The bundle exposes the generic Cordis `tuiControl`
service over a private local Unix-domain socket; it contains no Emacs Lisp, no
`emacsclient` shelling and no MCP server.

## Install and toggle

Add the bundle path to the `dsh-tui` profile:

```sh
dsh plugin --profile dsh-tui add /path/to/dsh-tui/plugins/emacs
```

The package declares `dsh.bundle.patch` (`cordis.patch.yml`) with one row:

```yaml
- id: emacs-tui-bridge
  name: '@alex/dsh-emacs'
```

`/plugins` lists it under the **Emacs TUI bridge** bundle, with the optional
`emacs-tui-bridge` row. Toggling that row (or the whole bundle) in `/plugins`
applies live through HMR: disabling closes the socket and removes both runtime
files immediately; enabling recreates them for the active interactive session.

## Lifecycle and security model

- The plugin registers `ctx.inject(['tuiControl'], ...)` and starts nothing until
  an interactive `dsh-tui` client opts into `capabilities.uiControl` during
  `initialize`. Headless `dst exec` / `dst raw`, `--stock` and `dsh web` runs
  provide no `tuiControl` and therefore create **zero** sockets or sidecar files.
- The runtime directory is resolved in order:
  `config.runtimeDir` -> `DSH_EMACS_RUNTIME_DIR` ->
  `$XDG_RUNTIME_DIR/dsh-emacs` (when non-empty) ->
  `$TMPDIR/dsh-emacs-<uid>`.
- The directory is created mode `0700` and verified with `lstatSync`: it must be a
  real directory owned by the current uid (never a symlink), and its mode is
  tightened/verified to `0700`. Startup fails closed with a logged warning if
  those checks fail.
- The Unix socket is `<dir>/<key>.sock`, chmod `0600` immediately after listen.
  The metadata sidecar is `<dir>/<key>.json`, written atomically through a
  `0600` temp file and `renameSync`, with mode `0600`.
- `<key>` is `<tuiPid || dshPid>-<randomHex6>`; the sidecar records:

  ```json
  {
    "version": 1,
    "socket": "/abs/path/to/run/<key>.sock",
    "pid": 12345,
    "dshPid": 12346,
    "profile": "dsh-tui",
    "cwd": "/canonical/working/directory",
    "tty": "/dev/pts/3",
    "startedAt": "2026-12-27T12:00:00.000Z"
  }
  ```

  `pid` is the interactive client's pid (falling back to `dshPid`), `dshPid` is
  the bridge process, the cwd is canonicalized with `realpathSync`, and `tty` is
  omitted when unknown.
- On startup the bridge scans `<dir>/*.json` and prunes sidecars whose `dshPid`
  (or `pid` when `dshPid` is absent) is dead (`ESRCH`), removing both the JSON
  and its socket. Live processes and `EPERM` foreign PIDs are left untouched.
- On bridge shutdown, `tuiControl` retraction or live plugin disable, the server
  destroys its connections, stops listening and unlinks both `<key>.sock` and
  `<key>.json` idempotently.
- Only local Unix-domain sockets are used (no TCP). The `0700` directory and
  `0600` files keep discovery and transport private to the current OS user.

## Wire protocol

One UTF-8 JSON object per `\n`-terminated line (NDJSON). Arbitrary chunk splits
and multiple pipelined lines per connection are supported; replies are written
in request order. A client may include an `"id"` string or finite number, which
is echoed on the corresponding reply (including error replies for that parsed
request).

Bounds:

- 512 KiB per line. A larger line gets
  `{"ok":false,"code":"text-too-large","error":"request exceeds 512 KiB limit"}`
  and the connection ends.
- 15 s idle read timeout (the connection closes) and 10 s per-request timeout
  (replies `{"ok":false,"code":"internal-error","error":"request timed out"}`).

### `ping`

```json
{"op":"ping"}
```

```json
{"ok":true,"version":1,"pid":12345,"dshPid":12346}
```

### `status`

```json
{"op":"status"}
```

Returns the live interactive status merged with instance facts:

```json
{
  "ok": true,
  "version": 1,
  "pid": 12345,
  "dshPid": 12346,
  "tty": "/dev/pts/3",
  "profile": "dsh-tui",
  "cwd": "/canonical/working/directory",
  "sessionId": "abc123",
  "title": "Refactor bridge",
  "state": "idle",
  "busy": false,
  "blocker": null,
  "draftLength": 0
}
```

`tty`, `profile`, `sessionId` and `title` are present when known (`title` only
when non-empty). `cwd` is the canonical live cwd when the session's working
directory changed (falling back to the live value if it cannot be resolved, or
to the sidecar's canonical cwd when absent). `blocker` is `null` or one of `approval`, `question`, `picker`,
`diff`, `overlay`, `help` or `search`. `state` is one of `idle`, `busy`, `modal-open`,
`switching` or `connecting`.

### `insert`

```json
{"op":"insert","text":"hello from Emacs\n","mode":"insert","submit":false}
```

Fields:

- `text` (required string): normalized CRLF/CR to LF; at most 256 KiB UTF-8;
  NUL/C0/C1 controls other than tab/LF are rejected. Whitespace-only text is
  allowed for composer edits but rejected when `submit` is true.
- `mode` (optional): `"insert"` (at the cursor, default), `"append"` (at the end)
  or `"replace"` (replace the draft).
- `submit`, `queue`, `force` (optional booleans): submit after editing; queue
  instead of steering while busy; force queue/submit behavior as supported by
  the interactive TUI.

Success:

```json
{
  "ok": true,
  "applied": "inserted",
  "submitted": false,
  "queued": false,
  "draftLength": 15,
  "folded": false
}
```

`applied` is `inserted`, `appended`, `replaced`, `submitted` or `queued`.
When the TUI is busy and the insert is queued/deferred, `reason: "busy"` is
included. `folded` is an optional boolean the TUI includes on success to report
whether smart-paste folding stored the inserted text as a `[Pasted #N]` pill
(`true`) or inserted it inline (`false`); older TUIs may omit it. When a large
or multi-line insert is folded, `draftLength` reflects the pill token left in
the composer (or `0` once an idle `submit: true` expands and submits it).

## Error replies

Replies with `ok: false` carry a stable `code` and a human-readable `error`:

| `code` | Meaning |
| --- | --- |
| `invalid-json` | Line was not valid JSON. |
| `invalid-request` | Unknown `op`, non-object request, bad field types/mode, unsafe control characters, empty submission, or TUI `invalid-input`. |
| `text-too-large` | Request line exceeded 512 KiB, or insert text exceeded 256 KiB UTF-8. |
| `ui-blocked` | A modal view owns input; includes `blocker` (e.g. `"approval"`) and `error: "TUI input is blocked by approval"`. |
| `not-ready` | Reverse RPC is unavailable (TUI unmounted/not ready). |
| `switching` | The TUI is switching sessions. |
| `connecting` | The TUI is still connecting. |
| `draft-non-empty` | The composer has existing draft text that the operation would disturb. |
| `internal-error` | Unexpected failure, including the 10 s request timeout. |

Example refusal:

```json
{"ok":false,"code":"ui-blocked","blocker":"approval","error":"TUI input is blocked by approval"}
```

Example too-large request line:

```json
{"ok":false,"code":"text-too-large","error":"request exceeds 512 KiB limit"}
```

## Emacs 31 client sketch

Discover candidates from `<runtime-dir>/*.json` (prefer `DSH_EMACS_RUNTIME_DIR`
when set), then connect with a local network process and a newline-aware filter:

```elisp
(let* ((runtime-dir (or (getenv "DSH_EMACS_RUNTIME_DIR")
                        (expand-file-name "dsh-emacs" (getenv "XDG_RUNTIME_DIR"))))
       (sidecar (car (directory-files runtime-dir t "\\.json\\'")))
       (socket (alist-get 'socket (json-parse-file sidecar :object-type 'alist)))
       (proc (make-network-process :name "dsh-tui-bridge"
                                   :family 'local
                                   :service socket
                                   :coding 'utf-8-unix
                                   :filter #'my/dsh-tui-filter
                                   :sentinel #'my/dsh-tui-sentinel)))
  (process-send-string
   proc
   (concat (json-encode '((op . "status") (id . 1))) "\n")))
```

Call `status` on each candidate (or read `profile`/`cwd` from sidecars) to build
the multi-TUI `completing-read` picker, show `title` with `cwd`/`profile`/`tty`,
and send one JSON object plus `\n` per `insert`. Split buffer text on `\n` and
parse each complete line; keep any trailing partial line for the next chunk.
