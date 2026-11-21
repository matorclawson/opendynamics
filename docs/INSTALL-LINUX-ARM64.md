# Install Zeoerp on Linux ARM64

Use an Ubuntu ARM64 machine with systemd and GNU Make. The commands below use a Zeoerp installer checkout and a reviewed `zeoerp-linux-arm64.tar.gz` from the same release. Obtain the archive's expected SHA-256 from the reviewed release manifest and set `REVIEWED_SHA256` to that value.

```sh
sudo make install-linux LINUX_ARTIFACT=/path/to/zeoerp-linux-arm64.tar.gz LINUX_SHA256="$REVIEWED_SHA256"
```

This installs the verified app and its Python runtime under `/opt/zeoerp`, enables `zeoerp.service`, and creates the dedicated unprivileged `zeoerp` user. Installation requires no network downloads. On a new host the service waits for the owner's books at `/var/lib/zeoerp/books.sqlite`.

Choose a company ID and port in `/etc/zeoerp/workspace.env`. To create new books for a company with ID `local` and base currency SGD, run these as the service user. Use the actual company and base unit when preparing private books.

```sh
sudo -u zeoerp /opt/zeoerp/current/python/bin/python3 -I -B -m zeoerp.ledger --books /var/lib/zeoerp/books.sqlite init
sudo -u zeoerp /opt/zeoerp/current/python/bin/python3 -I -B -m zeoerp.ledger --books /var/lib/zeoerp/books.sqlite company-create local "Example company" SGD 2
sudo systemctl start zeoerp.service
```

The workspace binds to `127.0.0.1` at the configured port (8765 by default). Use it from an operator-controlled session with private access to that loopback endpoint. The workspace serves one configured company and provides no login. Keep it off shared or public listeners. The service reads configuration from `/etc/zeoerp/workspace.env` and has write access to its private state directory. Keep an independent, appropriate private backup of the books. Before upgrading an existing books schema, stop the service, back up the books, and explicitly run the new release's `init` command as the service user.

Run `sudo make uninstall-linux` from the installer checkout to stop and remove the service and its installed release files. Books, configuration and the disabled-login service identity remain, preserving ownership for a later reinstall. Both commands can be repeated and refuse on non-ARM64 systems.

## Prepare and qualify a release

On the admitted Ubuntu ARM64 runner, build the exact checked-out commit and set `REVIEWED_SHA256` to the printed archive digest for verification.

```sh
make build-linux-arm64
make smoke-linux-arm64 LINUX_SHA256="$REVIEWED_SHA256"
```

The builder pins the native CPython 3.12.13 standalone archive from the 20260807 upstream release and the uv 0.12.2 build helper by exact artifact SHA-256. It installs only locked, hash-verified wheels, then packages Python, the installed dependencies, the committed application, the unit, and provenance. The smoke command starts the packaged workspace on loopback with temporary fictional books and verifies its response. The artifact check is native even when the source was reviewed elsewhere. [CPython 20260807 assets](https://github.com/astral-sh/python-build-standalone/releases/tag/20260807), [uv 0.12.2 assets](https://github.com/astral-sh/uv/releases/tag/0.12.2).

On an admitted disposable ARM64 Ubuntu systemd instance, also exercise the real install and uninstall lifecycle:

```sh
sudo make smoke-systemd-linux-arm64 DISPOSABLE_ARM_SMOKE=yes LINUX_SHA256="$REVIEWED_SHA256"
```

This check refuses an existing Zeoerp installation or identity. It installs twice, starts with fictional books, checks the dedicated owner and loopback response, then uninstalls twice and verifies that the books and configuration hashes match. Preserve the exact source, built archive and native terminal evidence outside the disposable machine. Use the same qualified archive for any later promotion.
