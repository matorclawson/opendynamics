# Installing on a server

One owner's books on one Linux server, behind Caddy. These are the operator's steps; nothing here runs by itself.

**Before you start**

- Node 24 or newer at `/usr/bin/node`. A release is source that Node runs, so one archive serves ARM64 and x86-64.
- A name for your books, and DNS for it and for `originals.` under it pointing straight at the server, not through a CDN
  or proxy (in Cloudflare, "DNS only"). Below, `books.example.com` stands for your name.
- Ports 4173 and 4174 free on loopback.
- A signed release: `MANIFEST.json`, `MANIFEST.json.sig`, the archive and the release public key. No release key exists
  yet, so there is no signed release to install until one does.

**Verify and unpack** (in the directory holding the release files and `release-public.pem`)

Go on only if both checks print `Signature Verified Successfully`.

```sh
umask 022
for f in MANIFEST.json opendynamics-VERSION.tar.gz; do
  base64 -d "$f.sig" > "$f.sig.bin"
  openssl pkeyutl -verify -pubin -inkey release-public.pem -rawin -in "$f" -sigfile "$f.sig.bin"
done
sudo mkdir -p /opt/opendynamics/releases
sudo tar -xzf opendynamics-VERSION.tar.gz -C /opt/opendynamics/releases
sudo install -m 644 release-public.pem /opt/opendynamics/
sudo ln -sfn releases/opendynamics-VERSION /opt/opendynamics/current
```

**Start**

```sh
id opendynamics >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin opendynamics
OD_HOST=books.example.com   # your name
sudo install -d -m 755 /etc/opendynamics
printf 'OPENDYNAMICS_URL=https://%s\nOPENDYNAMICS_PREVIEW_URL=https://originals.%s\n' "$OD_HOST" "$OD_HOST" | sudo tee /etc/opendynamics/env
sudo install -m 644 /opt/opendynamics/current/deploy/opendynamics.service /etc/systemd/system/
sudo install -m 644 /opt/opendynamics/current/deploy/opendynamics-upgrade.path /etc/systemd/system/
sudo install -m 644 /opt/opendynamics/current/deploy/opendynamics-upgrade.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now opendynamics-upgrade.path
sudo systemctl enable opendynamics
sudo systemctl restart opendynamics
curl --retry 10 --retry-connrefused -H 'host: localhost:4173' http://127.0.0.1:4173/health
sudo journalctl -u opendynamics | grep 'setup code'
```

Only when `/health` answers, put the app behind Caddy:

```sh
sed "s/books\.example\.com/$OD_HOST/g" /opt/opendynamics/current/deploy/site.caddy | sudo tee /etc/opendynamics/site.caddy
sudo chmod 644 /etc/opendynamics/site.caddy
grep -qxF 'import /etc/opendynamics/site.caddy' /etc/caddy/Caddyfile || echo 'import /etc/opendynamics/site.caddy' | sudo tee -a /etc/caddy/Caddyfile
sudo caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

Open your address (`https://books.example.com`) at once, enter the setup code and create the passkey. A passkey made here signs in at this
name only.

**Upgrade**

```sh
sudo /usr/bin/node /opt/opendynamics/current/apps/api/src/upgrade-cli.ts
```

It takes the newest release signed by the key in `/opt/opendynamics/release-public.pem`, downloads and verifies it, stops
the service, backs up the books to `/opt/opendynamics/backups`, switches `current` and starts it. If the new version does
not answer `/health`, the old version and the books as they were are put back, and what the new one left is kept as
`books.sqlite.failed-*`. Each run that switches is a line in `/opt/opendynamics/history.jsonl`.

The app can write anything in its data folder, so whatever the upgrade does there it does as the service's user, never as
root. The backups, the releases and the history are root's: the app cannot change what its books are restored from. To
restore one by hand, copy it where the service's user can read it, then use `backup-cli.ts restore` as that user.

**Installed before the upgrade button?** An upgrade changes only the release, never `/etc/systemd/system`. Once, after
upgrading to a release that has `deploy/opendynamics-upgrade.path`, install the three units and restart.

The new `opendynamics.service` takes your addresses from `/etc/opendynamics/env` and does not start without it. Write it
first, with the name your books are already served at (the old unit has it, and so does your passkey):

```sh
grep OPENDYNAMICS_ /etc/systemd/system/opendynamics.service   # your current addresses
OD_HOST=books.example.com   # that name
sudo install -d -m 755 /etc/opendynamics
test -f /etc/opendynamics/env || printf 'OPENDYNAMICS_URL=https://%s\nOPENDYNAMICS_PREVIEW_URL=https://originals.%s\n' "$OD_HOST" "$OD_HOST" | sudo tee /etc/opendynamics/env
for unit in opendynamics.service opendynamics-upgrade.path opendynamics-upgrade.service; do
  sudo install -m 644 "/opt/opendynamics/current/deploy/$unit" /etc/systemd/system/
done
sudo systemctl daemon-reload
sudo systemctl enable --now opendynamics-upgrade.path
sudo systemctl restart opendynamics
```

This replaces `opendynamics.service`: carry over anything else you changed in it.

**Back up** (as the service's user, naming the books it serves; each backup needs a new directory)

```sh
sudo install -d -m 700 -o opendynamics -g opendynamics /var/backups/opendynamics
sudo -u opendynamics env OPENDYNAMICS_DATA=/var/lib/opendynamics /usr/bin/node \
  /opt/opendynamics/current/apps/api/src/backup-cli.ts backup "/var/backups/opendynamics/$(date +%Y%m%dT%H%M%S)"
```

A backup on the same disk does not survive the disk: copy it elsewhere.

**Lost passkeys**

Open `https://books.example.com/login/reset`, press Start, and confirm the code it shows on the server, as the service's user:

```sh
sudo -u opendynamics env OPENDYNAMICS_DATA=/var/lib/opendynamics /usr/bin/node /opt/opendynamics/current/apps/api/src/main.ts auth reset CODE
```

Paste the token it prints back into the page. Never do this for a code you did not start yourself.

**Know before exposing it**

- Originals and books are stored unencrypted in `/var/lib/opendynamics`.
- Sign-in allows 20 requests a minute from one address (one /64 for IPv6). Someone with very many addresses can still
  disturb it. The address counted is the one that connects to Caddy, so no CDN or other proxy may stand in front of it:
  behind one, strangers and the owner share a limit and can lock each other out. `trusted_proxies` does not change this.
- Settings, Updates can ask for an upgrade. It takes your passkey and leaves `upgrade.request` in the data folder, which
  starts the command above as root. The app could ask on its own if it were taken over; all that installs is a newer
  release signed by your key.
