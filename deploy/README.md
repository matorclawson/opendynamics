# ZEO host handoff

This source candidate is for review. Do not install it on a production host. Nonlinear owns host drift, configuration, account provisioning, service lifecycle, activation and rollback. OpenDynamics owns signed artifacts and application-level verification. Never install a second client, server shim, toolchain or unsigned replacement on a host.

## Files and accounts

The product and signing identifier is ac.zeo.opendynamics. The sole entrypoint is opendynamics. See apps/api/src/host-policy.ts for the user and system layouts. Linux uses the ac-zeo-opendynamics system account with /usr/sbin/nologin, state mode 0700 and logs mode 0750. The canonical system binary link is /opt/ac.zeo/bin/opendynamics pointing to /opt/ac.zeo/apps/ac.zeo.opendynamics/current/opendynamics. Keep only that entry in bin. Provision /etc/ac.zeo/apps/ac.zeo.opendynamics/env as root with the service group and mode 0640. The legacy config is read first so canonical variables override it. Separate app and original HTTPS origins remain mandatory for remote access. Bind both upstreams only to loopback.

The templates are deploy/ac.zeo.opendynamics.service, deploy/ac.zeo.opendynamics-upgrade.service and deploy/ac.zeo.opendynamics-upgrade.path. The system macOS LaunchDaemon uses _zs-opendynamics and the server plist in this directory. The compatibility host requires Node 24+ on the service PATH. Native Rust host parity is pending. Do not deploy a compiler or build on the host.

## Release

Build four native targets on authorized runners. Supply OD_COMMIT as 12 lowercase hex characters and OD_RELEASED_AT as the UTC release timestamp at compilation. Match apps/api/package.json to the signed version. On macOS require the signing custodian to run codesign with Developer ID Application, identifier ac.zeo.opendynamics, --options runtime and --timestamp, verify the identifier and hardened runtime, notarize and verify acceptance before packaging. No credentials belong in the tree. The signer runs scripts/platform-release.ts with input root, fresh output path, version, 12-character commit and release time. Read the Ed25519 signing key from the isolated signing pipe on stdin. Inputs are <platform>/opendynamics only. The packager trusts the runner's native qualification and does not perform notarization.

Publish MANIFEST.json, MANIFEST.json.sig, all four archives and SHA256SUMS. The legacy source release builder is retained solely for the Node regression suite. Never offer a binary archive to an old source updater. Use a Nonlinear transition with a verified backup, separate account ownership review, canonical units and explicit ExecStart change. Preserve the old installation for recovery.

The trust file is /etc/ac.zeo/trust/release-trust.pub, with fallback only on absence to /etc/ac.zeo/opendynamics/release-public.pem. Non-system review builds can select an explicit public key with OPENDYNAMICS_RELEASE_KEY and a local bundle with OPENDYNAMICS_BUNDLE. A local bundle always disables activation. The source review command is opendynamics upgrade --dry-run --bundle DIR.

## Transition and rollback

The proposed Nonlinear lock contract requires root-controlled /etc/ac.zeo/host-profile.lock.json, clean drift and product-specific activation. Never synthesize a lock to force a deployment. The controller must independently authorize and consume nonlinear.request, reverify the signed artifact and hold the host lease. The external adapter is deploy/platform-activation.ts. Its Service implementation must gate external traffic from stop through health acceptance, verify the exact version and commit and isolate writes until success. Recheck the host lock at activation. Retain verified backups and failed databases. Stop for manual recovery if either snapshot or post-switch state is uncertain. Never roll a database backward after admitting writes.

A service account migration or launch label change belongs to Nonlinear. Use opendynamics migrate-paths --dry-run and opendynamics migrate-paths for the user data tree. A legacy-only directory can be inspected and backed up. Migrate it before starting a writable service.

## Local recovery

For the configured server, run the following on the host under the appropriate administrative authorization.

```sh
sudo -u ac-zeo-opendynamics env OPENDYNAMICS_DATA=/var/lib/ac.zeo/ac.zeo.opendynamics /opt/ac.zeo/bin/opendynamics auth reset CODE
```

Enter the confirmation only in the same browser. A replacement passkey invalidates prior sessions. OpenPassword mode does not fall back to this ceremony during a provider outage.
