## Log in once

**SSH keys or ssh-agent:** nothing to do, skip this step.

**Password, passphrase or 2FA:** choose *Log In*, pick the host and answer the prompts in the terminal.
File access and new terminals then share that connection.

It stays open for 30 minutes after the last use. To keep it longer:

```json
"rustiumSsh.controlPersist": "8h"
```
