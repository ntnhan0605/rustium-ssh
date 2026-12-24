## Pick one: Mutagen or sshfs

| | Mutagen (sync) | sshfs (mount) |
|---|---|---|
| Files live | in a local copy, kept in sync | on the host, read over the network |
| Best for | slow links, IntelliSense, formatters | large trees, quick edits |
| Dependency folders | never synced | visible |

**Mutagen**

```sh
brew install mutagen-io/mutagen/mutagen
```

**sshfs** (FUSE-T, no kernel extension)

```sh
brew install --cask \
  macos-fuse-t/cask/fuse-t \
  macos-fuse-t/cask/fuse-t-sshfs
```

*Install Tools* types the command into a terminal. Press Enter there to run it.

On Linux, install `sshfs` with your package manager.
