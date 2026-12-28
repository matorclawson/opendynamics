# Installing on a server

One owner's books on one Linux server, behind Caddy. These are the operator's steps; nothing here runs by itself.

**Before you start**

- Node 24 or newer at `/usr/bin/node`. A release is source that Node runs, so one archive serves ARM64 and x86-64.
- DNS for `dynamics.zeo.ac` and `originals.dynamics.zeo.ac` pointing at the server. To use other names, change both
  `deploy/opendynamics.service` and `deploy/site.caddy`.
- Ports 4173 and 4174 free on loopback.
- A signed release: `MANIFEST.json`, `MANIFEST.json.sig`, the archive and the release public key. No release key exists
  yet, so there is no signed release to install until one does.

**Verify and unpack** (in the directory holding the release files and `release-public.pem`)

Go on only if both checks print `Signature Verified Successfully`.

```sh
for f in MANIFEST.json opendynamics-VERSION.tar.gz; do
  base64 -d "$f.sig" > "$f.sig.bin"
  openssl pkeyutl -verify -pubin -inkey release-public.pem -rawin -in "$f" -sigfile "$f.sig.bin"
done
sudo mkdir -p /opt/opendynamics/releases
sudo tar -xzf opendynamics-VERSION.tar.gz -C /opt/opendynamics/releases
sudo install -m 644 release-public.pem /opt/opendynamics/releases/opendynamics-VERSION/
sudo ln -sfn releases/opendynamics-VERSION /opt/opendynamics/current
```

**Start**

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin opendynamics
sudo install -m 644 /opt/opendynamics/current/deploy/opendynamics.service /etc/systemd/system/
sudo install -D -m 644 /opt/opendynamics/current/deploy/site.caddy /etc/opendynamics/site.caddy
sudo systemctl daemon-reload && sudo systemctl enable --now opendynamics
sudo systemctl reload caddy
curl -H 'host: localhost:4173' http://127.0.0.1:4173/health
sudo journalctl -u opendynamics | grep 'setup code'
```

Open `https://dynamics.zeo.ac` at once, enter the setup code and create the passkey. A passkey made here signs in at this
name only.

**Know before exposing it**

- Originals and books are stored unencrypted in `/var/lib/opendynamics`. Back that directory up with `npm run books`.
- Sign-in has no rate limit. A stranger cannot sign in, but can disturb it: ten wrong setup codes lock enrollment until
  a restart, and a flood of sign-in requests can push the owner's own request out.
- Settings, Updates only checks for a newer release. Upgrading is the steps above again with the new version.
