# selfhost/

Scripts and templates for running One on your own Linux server. The full guide is
[docs/developer/SELF_HOSTING.md](../docs/developer/SELF_HOSTING.md).

```bash
ONE_APP_URL=https://one.example.com selfhost/install.sh     # install (user units); --system for system units
selfhost/backup.sh                                          # back up now (also nightly via one-backup.timer)
selfhost/restore-test.sh                                    # prove the newest backup restores
selfhost/restore.sh <dump> --yes                            # replace all One data with a backup
selfhost/upgrade.sh [--ref vX.Y.Z]                          # upgrade (backup, build, migrate, swap, health check)
selfhost/upgrade.sh --rollback --yes                        # undo the last upgrade (restores the pre-upgrade backup)
```

| File | Purpose |
|---|---|
| `install.sh` | one-command install; `--help` lists the options |
| `one.env.example` | every server setting, with comments; copied to your env file by `install.sh` |
| `run-server.sh` | runs the web server in the foreground (used by `one.service`) |
| `cron-tick.sh` | one scheduler tick (used by `one-cron.timer`, every 5 minutes) |
| `backup.sh`, `restore-test.sh`, `restore.sh` | backups, restore test, restore |
| `upgrade.sh` | upgrade and rollback |
| `lib.sh` | shared helpers (sourced by the scripts) |
| `sql/roles.sql` | database roles the migrations expect |
| `systemd/*.in` | unit templates (`install.sh` fills in paths and installs them) |
| `proxy/` | HTTPS reverse proxy examples for Caddy and nginx |
