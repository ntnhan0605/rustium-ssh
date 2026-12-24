# Changelog

## 0.7.1
- Fixed: a window opened on an sshfs mount showed an empty folder (only `.vscode`) after Mutagen was installed.
  The folder was synced to its new location, but the window stayed on the old one. It now switches by itself.
- Fixed: `.vscode/settings.json` was written into a mount point before the remote folder was mounted.

## 0.7.0
- **Tunnels**: *SSH: Forward Port...* makes a port of an SSH host available at `localhost` on this machine, so an
  app running there can be tested here. Lists the ports the host listens on; also takes `8080:3000` and `db:5432`.
  The new Tunnels view starts, stops, opens and copies them. Works through jump hosts and reuses the login.
- **Status page**: *SSH: Show Status* shows every host (connection, latency, system, disk), the tunnels, the mounted
  and synced folders, and the tools installed on this machine. Refreshes every 5 s while visible.
- Setup guide and README: jump hosts (`ProxyJump`).

## 0.6.0
- **Setup guide**: a Get Started walkthrough covering tools, open mode, hosts, login, first folder and settings.
  Open it with *SSH: Open Setup Guide*, the **?** in the SSH view or the remote menu in the status bar.
- New commands: *SSH: Install Tools (Mutagen / sshfs)...* and *SSH: Choose How Folders Open...*.

## 0.5.2
- sshfs mounts on macOS no longer create `._*` (AppleDouble) files next to new files and folders
  (`noappledouble`; with FUSE-T its NFS server is started through a small wrapper in `~/.rustium-ssh/bin`,
  because FUSE-T's sshfs ignores the option). Extended attributes can no longer be written there, so `cp` of
  a file that has some copies the content but reports an error (`cp -X` avoids it). Unmount and mount an already open folder again to apply it.
- Mounting no longer fails with "sshfs exited with code 0" when the mount appears a moment after sshfs exits.

## 0.5.1
- **Dependency folders are never synced** (either way): `node_modules`, `.venv`/`venv`, `__pycache__`,
  `target`, `.gradle`, `Pods`, `.dart_tool`, `bower_components`, ... (`rustiumSsh.syncDependencyDirs`).
  Install packages on each side separately; local installs (macOS binaries) stay local.
- Copying host `node_modules` to the local copy is now opt-in (`rustiumSsh.syncNodeModules`, default off).
- Changing the sync ignores / mode recreates the folder's session automatically (files are kept).

## 0.5.0
- **Sync mode (Mutagen)**: a remote folder is opened as a local copy kept in sync with the host
  (two-way, `.git` and `node_modules` left out; host changes arrive in ~2 s, saves are pushed at once).
  Each top-level `node_modules` is replicated host -> local, so TypeScript / Prettier / ESLint run locally.
  Typing, IntelliSense and formatting no longer wait on the network. `rustiumSsh.mountMode`: `auto`
  now prefers `sync` when mutagen is installed. Status bar shows synced / syncing / conflicts;
  *SSH: Show Sync Status*. Disconnect pauses the sessions; *Remove from Recent List* ends them.
  Mutagen joins the extension's ControlMaster (one login per host).
- **Tuned mounted folders**: sshfs-mounted folders get workspace settings that stop typing from
  waiting on the network (auto save on focus change, no format on save/paste, no node_modules
  auto-import scan); `.vscode/settings.json` is added to the host repo's `.git/info/exclude`.
  `rustiumSsh.tuneMountedFolders` turns it off.

## 0.4.2
- Icon: centered, with a transparent background (no more white edge on dark themes), and sharper at 256 px.

## 0.4.1
- sshfs mounts: longer attribute/dir caches (stat 30 s, dir/link 60 s, 100k entries) and SSH compression. Override with `rustiumSsh.sshfsOptions`.

## 0.4.0
- **Folders are mounted locally with sshfs** (FUSE-T on macOS) and opened as normal `file://` folders.
  VSRustium only opens local folders, so this is what makes *Connect in New/Current Window* and
  *Add to Workspace* work there. Explorer, Search, git and file watching now work on remote folders.
  Mounts reuse the shared ControlMaster (one login per host), are remounted when a window opens
  after a reboot, and are unmounted on *Disconnect*. `rustiumSsh.mountMode` = `auto` | `mount` | `virtual`.
- Remote Explorer layout as in VS Code: an **SSH** group (⚙ config, **+** new host) → hosts → recent folders,
  inline *Connect in Current Window* (→) / *Connect in New Window*, *Remove from Recent List*.
  Connected hosts get a green icon.
- **Add New SSH Host...**: type `ssh user@host -p 2222 -i key -J jump` and a `Host` block is written to the config.
- Remote indicator at the left of the status bar (`$(remote) SSH: host`) with the remote menu.
- *Close Remote Connection*, *Show Log*, *Settings*, *Connect Current Window to Host...*.
- Syntax highlighting for `~/.ssh/config`.
- **Git (SSH)** source control: git runs on the host over the shared ssh connection, not through the
  mount (git status on a ~350-file repo: >150 s through the mount, ~200 ms over ssh). Staged / Changes /
  Merge groups, diffs against index and HEAD, gutter change markers, stage / unstage / discard, commit
  (smart commit, amend), pull / push / fetch / sync / publish, checkout and create branch, branch and
  ahead/behind in the status bar, M/A/D/U letters in the Explorer. Mounted folders are added to
  `git.ignoredRepositories` so the built-in Git leaves them alone.

## 0.3.0
- **Several folders per host, each one an environment.** A folder gets a name (e.g. `prod`, `staging`)
  and a color when it is first opened, and is kept under its host in the **SSH** view.
- Terminals are named `<environment> · <host>` (`#2`, `#3`… for more than one), colored and started
  in the folder, with `RUSTIUM_ENV` / `RUSTIUM_ENV_ROOT` set on the remote shell.
- With several SSH folders in one window, *Open SSH Terminal* asks which environment.
- The status bar shows the environment of the focused remote editor or SSH terminal, in its color.
- Environment roots carry a colored ● in the explorer.
- New terminal profile **SSH (environment)** in the terminal *+* menu.
- Rename, recolor or remove an environment from the SSH view.
- Folders added to a workspace are named `<environment> · <host>`.

## 0.2.0
- Persistent shell channels (one round trip per file operation), stat/listing cache, grep search.

## 0.1.0
- First version: `sshfs://` file system, SSH terminals, hosts from `~/.ssh/config`.
