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
sudo mkdir -p /opt/ac.zeo/apps/ac.zeo.opendynamics/releases
sudo install -d -m 755 /var/log/ac.zeo /var/log/ac.zeo/opendynamics /var/lib/ac.zeo /var/lib/ac.zeo/opendynamics
sudo install -d -m 700 /var/lib/ac.zeo/opendynamics/backups
sudo tar -xzf opendynamics-VERSION.tar.gz -C /opt/ac.zeo/apps/ac.zeo.opendynamics/releases
sudo install -D -m 644 release-public.pem /etc/ac.zeo/opendynamics/release-public.pem
sudo ln -sfn releases/opendynamics-VERSION /opt/ac.zeo/apps/ac.zeo.opendynamics/current
sudo install -d -m 755 /opt/ac.zeo/bin
sudo ln -sfn /opt/ac.zeo/apps/ac.zeo.opendynamics/current/apps/api/src/cli.ts /opt/ac.zeo/bin/opendynamics
```

**Start**

```sh
id opendynamics >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin opendynamics
OD_HOST=books.example.com   # your name
sudo install -d -m 755 /etc/ac.zeo/opendynamics
printf 'OPENDYNAMICS_URL=https://%s\nOPENDYNAMICS_PREVIEW_URL=https://originals.%s\n' "$OD_HOST" "$OD_HOST" | sudo tee /etc/ac.zeo/opendynamics/env
sudo install -m 644 /opt/ac.zeo/apps/ac.zeo.opendynamics/current/deploy/ac.zeo.opendynamics.service /etc/systemd/system/
sudo install -m 644 /opt/ac.zeo/apps/ac.zeo.opendynamics/current/deploy/ac.zeo.opendynamics-upgrade.path /etc/systemd/system/
sudo install -m 644 /opt/ac.zeo/apps/ac.zeo.opendynamics/current/deploy/ac.zeo.opendynamics-upgrade.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ac.zeo.opendynamics-upgrade.path
sudo systemctl enable ac.zeo.opendynamics
sudo systemctl restart ac.zeo.opendynamics
curl --retry 10 --retry-connrefused -H 'host: localhost:4173' http://127.0.0.1:4173/health
sudo journalctl -u ac.zeo.opendynamics | grep 'setup code'
```

Only when `/health` answers, put the app behind Caddy:

```sh
sed "s/books\.example\.com/$OD_HOST/g" /opt/ac.zeo/apps/ac.zeo.opendynamics/current/deploy/site.caddy | sudo tee /etc/ac.zeo/opendynamics/site.caddy
sudo chmod 644 /etc/ac.zeo/opendynamics/site.caddy
grep -qxF 'import /etc/ac.zeo/opendynamics/site.caddy' /etc/caddy/Caddyfile || echo 'import /etc/ac.zeo/opendynamics/site.caddy' | sudo tee -a /etc/caddy/Caddyfile
sudo caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

Open your address (`https://books.example.com`) at once, enter the setup code and create the passkey. A passkey made here signs in at this
name only.

**Upgrade**

```sh
sudo /opt/ac.zeo/bin/opendynamics upgrade
```

It takes the newest release signed by the key in `/etc/ac.zeo/opendynamics/release-public.pem`, downloads and verifies it, stops
the service, backs up the books to `/var/lib/ac.zeo/opendynamics/backups`, switches `current` and starts it. If the new version does
not answer `/health`, the old version and the books as they were are put back, and what the new one left is kept as
`books.sqlite.failed-*`. Each run that switches is a line in `/var/log/ac.zeo/opendynamics/history.jsonl`.

The app can write anything in its data folder, so whatever the upgrade does there it does as the service's user, never as
root. The backups, the releases and the history are root's: the app cannot change what its books are restored from. To
restore one by hand, copy it where the service's user can read it, then use `/opt/ac.zeo/bin/opendynamics restore` as that user.

**Back up** (as the service's user, naming the books it serves; each backup needs a new directory)

```sh
sudo install -d -m 700 -o opendynamics -g opendynamics /var/lib/ac.zeo/opendynamics/manual-backups
sudo -u opendynamics env OPENDYNAMICS_DATA=/var/lib/ac.zeo/ac.zeo.opendynamics \
  /opt/ac.zeo/bin/opendynamics backup "/var/lib/ac.zeo/opendynamics/manual-backups/$(date +%Y%m%dT%H%M%S)"
```

A backup on the same disk does not survive the disk: copy it elsewhere.

**Lost passkeys**

Open `https://books.example.com/login/reset`, press Start, and confirm the code it shows on the server, as the service's user:

```sh
sudo -u opendynamics env OPENDYNAMICS_DATA=/var/lib/ac.zeo/ac.zeo.opendynamics /opt/ac.zeo/bin/opendynamics auth reset CODE
```

Paste the token it prints back into the page. Never do this for a code you did not start yourself.

**Know before exposing it**

- Originals and books are stored unencrypted in `/var/lib/ac.zeo/ac.zeo.opendynamics`.
- Sign-in allows 20 requests a minute from one address (one /64 for IPv6). Someone with very many addresses can still
  disturb it. The address counted is the one that connects to Caddy, so no CDN or other proxy may stand in front of it:
  behind one, strangers and the owner share a limit and can lock each other out. `trusted_proxies` does not change this.
- Settings, Updates can ask for an upgrade. It takes your passkey and leaves `upgrade.request` in the data folder, which
  starts the command above as root. The app could ask on its own if it were taken over; all that installs is a newer
  release signed by your key.
