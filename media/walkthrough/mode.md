## How remote folders open

- **auto** (default): sync if Mutagen is installed, else mount if sshfs is installed, else virtual.
- **sync**: a local copy under `~/.rustium-ssh/sync`, kept in sync by Mutagen.
- **mount**: the remote folder, mounted under `~/.rustium-ssh/mnt` with sshfs.
- **virtual**: an `sshfs://` folder. Nothing to install, but no built-in search or file watching.
  VSRustium cannot open these.

```json
"rustiumSsh.mountMode": "auto"
```

The choice applies to the folders you open from now on.
