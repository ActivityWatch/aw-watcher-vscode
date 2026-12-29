# aw-watcher-vscode

This extension allows [ActivityWatch](https://activitywatch.net), the free and open-source time tracker, to keep track of the projects and programming languages you use in VS Code.

The extension is published on [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=activitywatch.aw-watcher-vscode) and [Open VSX](https://open-vsx.org/extension/ActivityWatch/aw-watcher-vscode).

The source code is available at https://github.com/ActivityWatch/aw-watcher-vscode

## Features

**New since 0.5.0:** besides the file, project and language you work in, this extension now also records the names and folders of all your open terminals, whether you are debugging, and the address of your Git remote. To turn the extension off, set `aw-watcher-vscode.enabled` to `false` and run the command **Reload ActivityWatch**; there is no separate switch for these details.

Sends following data to ActivityWatch:
- current project name and file name (plus path relative to the project root)
- programming language
- current Git branch and remote URL (credentials embedded in the remote are removed)
- workspace name (from the `.code-workspace` file)
- editor name (VS Code, Cursor, VSCodium, …)
- the names of all open terminals and the folders they are in (the full path for the active one)
- whether a debug session is running, and its type (such as `python`)

Fast-changing values (cursor position, open files, uncommitted change count, window focus) are deliberately not sent: ActivityWatch only merges consecutive heartbeats whose data is identical, so each change would start a new near-zero-duration event instead of extending the current one.

Currently VS Code extensions don't support getting file/project names for non-editable files, therefore this results in the value "unknown" for those properties. (For instance when opening logo.png this happens)

## Editor activity and total VS Code time

This watcher sends heartbeats when the active editor or selection changes, on
terminal/debug events, and every five seconds while the window is focused
(subject to the configured rate limit). One closing heartbeat is sent on blur.
The periodic heartbeat keeps file/project durations growing while you read or
think without moving the cursor. It pauses while `aw-watcher-afk` on the same
computer says that you are away. That takes a few minutes to notice, and without
that watcher focus alone keeps the events growing: for exact active time,
intersect this bucket with `aw-watcher-afk` data.

Terminal and sidebar interactions can retain the last active text editor's file
and project; this is context, not proof of which pane you used. This bucket is
not a precise total of all VS Code usage or per-terminal input time.

For total application usage, keep your window watcher and `aw-watcher-afk` running.
In ActivityWatch's **Activity** view, select the correct host and date, then look
for VS Code in **Top Applications** (for example, `code` on Linux/X11). Leave AFK
filtering enabled to exclude idle periods according to your AFK timeout. This
includes active use of terminals and sidebars while the VS Code window is active,
but does not identify the pane, terminal command, file, or project used.

Application names vary across platforms and VS Code variants. Window tracking
requires a watcher compatible with your desktop; see the
[window watcher list](https://docs.activitywatch.net/en/latest/watchers.html#window-watchers),
including the alternatives for Wayland.

## Requirements

- VS Code `1.85.0` or later (the extension runs on the editor's bundled Node runtime).
- A running ActivityWatch server (the extension connects to `http://127.0.0.1:5600` by default).
- To build from source: Node `22.13+` on the 22.x line, or Node `24+`, as required by the locked development dependencies.

## VS Code-compatible editors

When this extension runs in VS Code-compatible editors, it uses a distinct
ActivityWatch client and bucket name for each known editor so their activity
streams do not overlap:

- VS Code: `aw-watcher-vscode`
- VSCodium: `aw-watcher-vscodium`
- Cursor: `aw-watcher-cursor`
- Windsurf: `aw-watcher-windsurf`
- Antigravity: `aw-watcher-antigravity`

## Install Instructions

To install this extension, search for aw-watcher-vscode in the Extensions sidebar in VS Code, and install the one with ActivityWatch as the publisher name. And that's it, if Activity Watch was running, it should detect this vs-code watcher automatically. Give it some time to have some data to display and it should show in the ActivityWatch Timeline and Activity sections soon.

## Publishing (maintainers)

`.github/workflows/publish.yml` runs for pushed `v*` tags. The tag must match
`package.json` exactly (for version `0.7.1`, use `v0.7.1`); a manual dispatch
must also select that tag, not `master`. Merge the workflow before creating the
first release tag so that the tagged commit contains it.

The workflow lints, runs the extension-host tests, and packages one VSIX. Two
independent jobs publish that same file to Visual Studio Marketplace and
Open VSX. There are no tokens: both stores trust this workflow, after an owner
of `activitywatch` has registered it there once.

- Marketplace: [manage](https://marketplace.visualstudio.com/manage), publisher
  `activitywatch`, **Trusted Publishing**, **Create**.
- Open VSX: [Settings, Trusted Publishers](https://open-vsx.org/user-settings/trusted-publishers),
  namespace `ActivityWatch`, GitHub Actions.

In both: owner `ActivityWatch`, repository `aw-watcher-vscode`, workflow
`publish.yml`, environment `stores`.

A registration is not tied to a branch or tag: any ref that runs the registered
workflow file is trusted. The `stores` environment is what limits publishing, so
set it up before the first tag: the GitHub environment `stores`, limited to tags
`v*`, and a rule that only admins can create `v*` tags. GitHub creates a missing
environment without any protection.

If one store fails, fix its registration and rerun the failed job; a version
that is already published is skipped. Then check both store listings.

## Commands

#### Reload ActivityWatch

Connects again right away and applies changed server settings. If the server was not running when VS Code started, the extension looks for it every 30 seconds by itself.

## Extension Settings

This extension adds the following settings:

- `aw-watcher-vscode.maxHeartbeatsPerSec`: Limits repeated heartbeats for the same file and branch. Fractional values are allowed (e.g. `0.5` permits one every 2 seconds); file/branch changes and the closing heartbeat bypass this limit. The periodic timer checks every 5 seconds, so the rate is an upper bound, not a send schedule. At low rates the pulse merge window grows to cover the configured interval plus 10 seconds (minimum 20 seconds), so a setting such as `0.02` still builds continuous durations. This wider window can also bridge short gaps; use AFK filtering for active-time queries.
- `aw-watcher-vscode.enabled`: Enable or disable the ActivityWatch editor watcher (default: `true`).
- `aw-watcher-vscode.serverUrl`: Optional ActivityWatch server URL. Leave empty to use the default (`http://127.0.0.1:5600`).
- `aw-watcher-vscode.authUser` / `aw-watcher-vscode.authPassword`: Optional HTTP Basic Auth credentials, for servers behind an nginx reverse proxy with `auth_basic`. Change takes effect after the **Reload ActivityWatch** command (or a window reload). Sent as an `Authorization` header.

`serverUrl`, `authUser` and `authPassword` are machine-scoped: they are read from user (or remote machine) settings only, never from a workspace's `.vscode/settings.json`, and are restricted in untrusted workspaces. Otherwise a cloned repository could redirect your heartbeats and credentials to another host.

## Development

```sh
git clone https://github.com/ActivityWatch/aw-watcher-vscode
cd aw-watcher-vscode
git -c core.symlinks=false submodule update --init --recursive
npm install
npm run lint
npm run compile
npm run test:mocha        # unit tests (no extension host)
npm test                  # integration tests via @vscode/test-cli
npm run package           # produces a .vsix
```

On Windows you may need to run `git -c core.symlinks=false submodule update ...` to avoid symref errors.

## Error reporting

If you run into any errors or have feature requests, please [open an issue](https://github.com/ActivityWatch/aw-watcher-vscode).

<!--
## Known Issues

Calling out known issues can help limit users opening duplicate issues against your extension.
-->

## Notes on use with Windows Subsystem for Linux (WSL)

#### Problem
If you are running ActivityWatch on your Windows machine but work in VS Code inside a WSL remote window, aw-watcher-vscode will attempt to connect to the aw-server via localhost:5600, but since WSL runs on a different subnet than your Windows machine, port-forwarding IS required.

#### Temporary Solution
This can be accomplished by locating the "PORTS" view under `View > Open View > Ports` and selecting `Add Port`, then typing in `5600` (no quotes). This auto-forwards the WSL subnet's localhost port 5600 to your Windows machine's `localhost:5600`.

#### Network safety

Do not create a wildcard `netsh portproxy` listener for port `5600`: ActivityWatch's local server has no authentication, and listening on all interfaces can expose your activity history to the LAN. `connectaddress=*` is not a supported forwarding target. Network setup depends on the WSL networking mode; prefer the editor's per-workspace forwarding above rather than a persistent host-wide listener.

## Contributors

The 0.6/0.7 modernization and the roll-up of long-pending community pull requests
were done by [@ComfyChloe](https://github.com/ComfyChloe) in her maintained fork and
upstreamed here with her authorship preserved. The rolled-up changes originate from:

- [@liv10let](https://github.com/liv10let): HTTP Basic Auth ([#51](https://github.com/ActivityWatch/aw-watcher-vscode/pull/51))
- [@johnyoonh](https://github.com/johnyoonh): distinct buckets for VS Code-compatible editors ([#50](https://github.com/ActivityWatch/aw-watcher-vscode/pull/50))
- [@kepptic](https://github.com/kepptic): terminal context, editor enrichment, multi-window fix ([#48](https://github.com/ActivityWatch/aw-watcher-vscode/pull/48))
- [@blsmth](https://github.com/blsmth): terminal tracking ([#44](https://github.com/ActivityWatch/aw-watcher-vscode/pull/44))
- [@ishanarora](https://github.com/ishanarora): untrusted workspace support ([#40](https://github.com/ActivityWatch/aw-watcher-vscode/pull/40))
- [@kristof-ringleff](https://github.com/kristof-ringleff): editor label in event data ([#39](https://github.com/ActivityWatch/aw-watcher-vscode/pull/39))
- [@gignsky](https://github.com/gignsky): WSL port-forwarding notes ([#37](https://github.com/ActivityWatch/aw-watcher-vscode/pull/37))
- [@Thopiax](https://github.com/Thopiax): workspace name ([#36](https://github.com/ActivityWatch/aw-watcher-vscode/pull/36))
- [#53](https://github.com/ActivityWatch/aw-watcher-vscode/pull/53) and [#54](https://github.com/ActivityWatch/aw-watcher-vscode/pull/54): heartbeat rate limit and editor-time docs

## Release Notes

See [`CHANGELOG.md`](CHANGELOG.md) for the full release history. Highlights:

### 0.7.0

 - Terminal tracking: active terminal name and working directory (with `lsof` fallback), all-terminal labels.
 - Editor enrichment: cursor position, Git dirty count + remote, debug state, open editors, relative paths, focus state.
 - Only the focused window sends heartbeats (fixes multi-window pulse merging).
 - `maxHeartbeatsPerSec` is now honoured, including fractional values; logging moved to an Output channel.
 - Distinct buckets for Cursor / VSCodium / Antigravity; dynamic `editor` field; `workspace` field.
 - `serverUrl` / `enabled` settings now take effect, plus Basic Auth support for nginx-proxied servers.

### 0.6.0

 - The new `aw-client-js` uses global `fetch` in VS Code's bundled runtime. For the current source-build Node requirement, see [Requirements](#requirements).
 - Bumped `engines.vscode` to `^1.85.0` and `typescript` to `5.6.x`.
 - Replaced `tslint` with `eslint`; added `prettier` and a GitHub Actions CI workflow.
 - Updated `aw-client-js` to its current master (drops `axios`).
 - Added `aw-watcher-vscode.enabled` and `aw-watcher-vscode.serverUrl` settings.
 - Tightened `activationEvents` from `["*"]` to `["onStartupFinished"]`.

### 0.5.0

 - Updated publisherId to `activitywatch`.
 - Added support for VSCodium.
 - Added support for VSCode remote.

### 0.4.1

Updated aw-client-js, media and npm dependencies.

### 0.4.0

Updated submodules aw-client-js and media to latest

fixed the extension to work with the latest aw-client:
- AppEditorActivityHeartbeat --> IAppEditorEvent
- createBucket --> ensureBucket
- options object in AWClient constructor
- timestamp should be a Date not a string

### 0.3.3

Fixed security vulnerability of an outdated dependency.

### 0.3.2

Added `maxHeartbeatsPerSec` configuration.

### 0.3.0

Refined error handling and heartbeat logic.

### 0.2.0

Refined error handling and README.

### 0.1.0

Initial release of aw-watcher-vscode.
