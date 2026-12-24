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

Behind a jump host? Add `-J`:

```sh
ssh -J ops@bastion.example.com deploy@10.0.0.5
```

Hosts already in `~/.ssh/config` show up in the **SSH** view by themselves.
