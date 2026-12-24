## Add a host

Type the command you would use in a terminal:

```sh
ssh deploy@example.com -p 2222 -i ~/.ssh/id_ed25519
```

It is saved to your SSH config as a normal entry:

```
Host example.com
  HostName example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
```

Hosts already in `~/.ssh/config` show up in the **SSH** view by themselves.
