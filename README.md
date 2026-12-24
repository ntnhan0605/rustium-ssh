# Rustium SSH

Open remote folders over SSH in VSRustium, VSCodium, VS Code or any Code-OSS build, **without installing a server on the remote host**.
The UI follows VS Code's Remote-SSH / Remote Explorer.

- Remote folders are **mounted locally with sshfs** and opened as normal folders, so Explorer, Search, git and
  file watching work. Without sshfs it falls back to an `sshfs://<host>/<path>` virtual folder (VS Code / VSCodium only).
- **Each remote folder is an environment** with its own name and color, so `prod`, `staging` and `api` never get mixed up.
- SSH terminals open directly in the folder and carry the environment's name and color.
- Hosts are read from `~/.ssh/config` (including `Include`) and shown in the **SSH** view on the activity bar.
- `grep`-based text search inside a remote folder (right-click a folder → *Search Text in Remote Folder*).

It uses the system `ssh` binary with a shared `ControlMaster` connection (socket `~/.ssh/rsm-%C`),
so keys, ssh-agent, ProxyJump and every `~/.ssh/config` option work as usual.

## Setup (macOS)
Run **SSH: Open Setup Guide** (or click **?** in the SSH view) for a step-by-step guide inside the editor.

```sh
brew install --cask macos-fuse-t/cask/fuse-t macos-fuse-t/cask/fuse-t-sshfs
```
FUSE-T needs no kernel extension. Mounts live under `~/.rustium-ssh/mnt/<host>/<hash>/<folder>`.
VSRustium only opens local folders, so sshfs is required there.


## Sync mode (recommended for slow links)
With [Mutagen](https://mutagen.io) installed (`brew install mutagen-io/mutagen/mutagen`), remote folders open
as a local copy under `~/.rustium-ssh/sync` that is kept in sync with the host. Editing, IntelliSense,
formatters and linters run on local files; changes reach the host about a second after saving, and
host-side changes (git checkout, generated files) come back in ~2 s. `.git` stays on the host (use the
Git (SSH) view). Dependency folders (`node_modules`, `.venv`, `target`, ... see `rustiumSsh.syncDependencyDirs`)
are never synced: run `pnpm install` / `pip install` locally to run the project here, and on the host to run it there.
The status bar shows *synced* / *syncing* / conflicts. Set `rustiumSsh.mountMode` to `mount` to use sshfs instead.

## Remote Explorer
- **SSH** group: ⚙ opens the SSH config, **+** is *Add New SSH Host...* (type `ssh user@host -p 2222 -A`).
- Host / folder: → *Connect in Current Window*, ▢ *Connect in New Window*; right-click for *Add to Workspace*,
  terminal, log in, disconnect, *Remove from Recent List*. A green icon means the host is connected.
- Status bar, far left: `SSH: <host>` when the window is remote; click it for the remote menu
  (*Connect to Host...*, *Close Remote Connection*, *Show Log*...).

## Git (SSH)
Git does not run through the mount: every file git looks at would cost a network round trip
(minutes for `git status` on a slow link). Instead the **Git (SSH)** provider in the Source Control view runs
git on the host itself, over the same ssh connection, in milliseconds.

- Staged Changes / Changes / Merge Changes, click a file for its diff (index or HEAD), change markers in the gutter.
- Stage, unstage, discard (untracked files are deleted on the host, after a confirmation), commit (Ctrl+Enter),
  amend, smart commit, pull, push, fetch, sync, publish, checkout, create branch.
- Branch and ↓↑ counts in the status bar; M / A / D / U letters in the Explorer.
- Mounted folders are added to `git.ignoredRepositories`, so the built-in Git does not scan them
  (reload the window once after the first mount). Turn this off with `rustiumSsh.git.hideMountsFromBuiltinGit`.
- Push / pull use the host's credentials (its ssh keys or credential helper). If they need a password,
  the error offers *Open Terminal* to run the command by hand.

## Several folders, one environment each
1. In the **SSH** view, click **+ folder** (*Add Remote Folder…*) on a host and enter a path.
2. Give the folder an environment name, for example `prod`. A color is assigned automatically.
3. Choose *Add to Workspace* to keep several environments side by side in one window, or open the folder in its own window.

Saved folders stay under their host in the SSH view. Right-click a folder there to open a terminal,
add it to the workspace, rename it, change its color or remove it from the list.

Here is how each environment stays distinct:

| Where | What you see |
|---|---|
| Terminal tab | `prod · myserver` in the environment color (`#2`, `#3`… for more terminals) |
| Remote shell | `$RUSTIUM_ENV` and `$RUSTIUM_ENV_ROOT` are set, so you can add them to your prompt |
| Explorer | colored ● on the environment's root folder; the workspace folder is named `prod · myserver` |
| Status bar | environment of the focused remote file or SSH terminal; click it for a terminal there |
| Terminal **+** menu | the **SSH (environment)** profile |

When a window holds several SSH folders, *SSH: Open SSH Terminal* asks which environment to use, unless a remote file is focused.

Tip: to show the environment in the remote prompt, add this to the remote `~/.bashrc`:
`[ -n "$RUSTIUM_ENV" ] && PS1="[$RUSTIUM_ENV] $PS1"`.

## Tunnels: run on the host, test here
Start the app on the host (for example `npm run dev` in an SSH terminal), then run **SSH: Forward Port...** and pick its
port. It opens at `http://localhost:<port>` on this machine. If that port is taken here, the next free one is used.

| Type | To reach |
|---|---|
| `3000` | port 3000 of the host |
| `8080:3000` | the same, at `localhost:8080` here |
| `db:5432` | port 5432 of `db`, a machine the host can reach |

Tunnels listen on 127.0.0.1 only. They close with the window or when the host is disconnected, and stay listed in the
**Tunnels** view so you can start them again.

## Status
**SSH: Show Status** (the pulse icon in the SSH view) shows each host's connection and latency, the tunnels, the mounted and
synced folders, and the tools installed here. It only contacts hosts that are already connected.

## Jump hosts
Set `ProxyJump` in `~/.ssh/config`, or type `ssh -J user@bastion user@host` in *Add New SSH Host...*. Terminals, mounts,
sync, Git and tunnels all go through it. Do not put `-J` in `rustiumSsh.extraArgs`: sshfs and Mutagen do not get those.

## Password / passphrase / 2FA
File operations run non-interactively (`BatchMode=yes`). If the host needs a password, use
**SSH: Log In** (or the *Log In* button on the prompt). A terminal opens and you log in once. That
session becomes the shared connection for file access and stays open for `rustiumSsh.controlPersist` (default 30m).

## Settings
| Setting | Default | |
|---|---|---|
| `rustiumSsh.sshPath` | `ssh` | OpenSSH client binary |
| `rustiumSsh.configFile` | `~/.ssh/config` | where hosts are listed from |
| `rustiumSsh.controlPersist` | `30m` | how long the shared connection stays open |
| `rustiumSsh.connectTimeout` | `15` | seconds |
| `rustiumSsh.cacheTtl` | `10` | seconds to cache file info / listings (0 = off) |
| `rustiumSsh.persistentShell` | `true` | keep shells open for one round trip per file operation |
| `rustiumSsh.extraArgs` | `[]` | extra `ssh` arguments (not used by sshfs mounts) |
| `rustiumSsh.mountMode` | `auto` | `sync` (Mutagen), `mount` (sshfs), `virtual` (sshfs://) or `auto` (the first of these that is installed) |
| `rustiumSsh.sshfsPath` | | sshfs binary; empty = auto-detect |
| `rustiumSsh.sshfsOptions` | `[]` | extra `sshfs -o` options |
| `rustiumSsh.mountRoot` | `~/.rustium-ssh/mnt` | where folders are mounted |
| `rustiumSsh.git.enabled` | `true` | Git (SSH) source control |
| `rustiumSsh.git.hideMountsFromBuiltinGit` | `true` | add mounts to `git.ignoredRepositories` |
| `rustiumSsh.git.smartCommit` | `false` | commit all changes when nothing is staged |

## Known limitations
- Language servers, debuggers and other extensions run locally, not on the remote host.
- With the `virtual` mode, the built-in Search view and file watching do not work on `sshfs://` folders.
  Use the grep command and *SSH: Refresh Remote Files* instead. Mounted folders do not have this limit.
- Search on a mounted folder reads files over the network: large trees are slower than locally.
- The remote host needs a POSIX shell. `base64` and `mktemp` are needed for the persistent shell; without them it falls back to one ssh call per operation.

## Development
```sh
node test/env.test.js              # environments, colors, terminal naming (no SSH needed)
node test/mount.test.js            # mount paths, sshfs args, Add New SSH Host parsing (no SSH needed)
node test/guide.test.js            # setup guide: steps, commands and media (no SSH needed)
node test/restore.test.js          # reopening mounted folders, moving to the synced copy (no SSH needed)
node test/tunnel.test.js [host]    # port parsing, status page; with a host, real tunnels (needs python3 there)
node test/git.test.js [host]       # git status parsing; with a host, real git in a temp repo there
node test/fs.test.js <host>        # file system against a real host (creates ~/rsm-test)
npx @vscode/vsce package           # builds rustium-ssh-<version>.vsix
```

## License
MIT
