# Changelog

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
