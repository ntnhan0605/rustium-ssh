# Rustium SSH

Open remote folders over SSH in VSRustium, VSCodium, VS Code or any Code-OSS build, **without installing a server on the remote host**.

- Remote files appear as an `sshfs://<host>/<path>` folder (browse, open, edit, save, create, rename, delete, copy).
- **Each remote folder is an environment** with its own name and color, so `prod`, `staging` and `api` never get mixed up.
- SSH terminals open directly in the folder and carry the environment's name and color.
- Hosts are read from `~/.ssh/config` (including `Include`) and shown in the **SSH** view on the activity bar.
- `grep`-based text search inside a remote folder (right-click a folder → *Search Text in Remote Folder*).

It uses the system `ssh` binary with a shared `ControlMaster` connection (socket `~/.ssh/rsm-%C`),
so keys, ssh-agent, ProxyJump and every `~/.ssh/config` option work as usual.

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
| `rustiumSsh.extraArgs` | `[]` | extra `ssh` arguments |

## Known limitations
- Language servers, debuggers and other extensions run locally, not on the remote host.
- The built-in Search view and file watching do not work on `sshfs://` folders. Use the grep command
  and *SSH: Refresh Remote Files* instead.
- The remote host needs a POSIX shell. `base64` and `mktemp` are needed for the persistent shell; without them it falls back to one ssh call per operation.

## Development
```sh
node test/env.test.js              # environments, colors, terminal naming (no SSH needed)
node test/fs.test.js <host>        # file system against a real host (creates ~/rsm-test)
npx @vscode/vsce package           # builds rustium-ssh-<version>.vsix
```

## License
MIT
