# OpenDynamics ZEO candidate

Run unprivileged on disposable books under a leased runner. This review build contains the native Rust client, exports and backup tools. Server, path migration, authentication, automatic backup path discovery and upgrade checks use an embedded compatibility application requiring Node 24+. Only opendynamics belongs on PATH. Never deploy this source build.

## Device onboarding

Run `opendynamics discover`. Start `opendynamics pair --server https://books.example.org --id intake-1 --role intake`. Use a dedicated private profile per device. The default is ~/.config/ac.zeo/opendynamics/profile.json. An optional --ca file configures a private CA. Read the transient .request file privately. In /devices/add enter its request code, compare both full public key fingerprints, origin, name and role and use a fresh passkey. Enter the browser confirmation on the waiting CLI's stdin. Never put a token into shell history. Revoke lost profiles from /devices. A timeout after finish may require revoking a stranded device before pairing anew.

Profiles from 7c41 lack the host fingerprint. Revoke them in the browser and pair again. Preserve host_identity.ed25519 with the private device registry separately from financial backups. Losing that key requires supervised recovery. A restored accounting snapshot intentionally starts without device credentials.

Use `opendynamics status --json` for upload_version and book_version. Use upload_version as V below. For entries post and bank match use entity_version from docs show plus the observed review version or bank revision respectively. For entries reverse use entity_version from entries show. For bank import prefer bank_stream_version from status. This token covers the single company feed and includes bank activity and undo history. A strict book_version remains valid for every bookkeeping command. Quoted amounts in flags are decimal strings. Posting JSON accepts positive integer minor units through 9007199254740991 as bare integers. Use canonical decimal strings for larger values through signed i64 max. A full review requires all six metadata fields. Partial metadata is returned in the upload receipt. A bookkeeper must re-read the review before posting.

```sh
opendynamics docs upload invoice.pdf --vendor Example --invoice-no A1 --date 2026-12-01 --currency GBP --amount 12.34 --expense-account office --expected-version "$V" --request-id intake-A1
opendynamics docs list --status unresolved --limit 20
opendynamics reports pack --from 2026-12-01 --to 2026-12-31 --out december.zip
```

On an uncertain write retry the identical request with its original version and ID. On conflict inspect current state before making a new decision. Restart pagination when the book version changes. Readers can download packs including originals. Keep that permission in mind when assigning intake. Admins can also list devices and revoke by fingerprint using device_version from devices list as --expected-version, with device approval and upgrades reserved to an interactive owner.

## Local previews

Run `opendynamics preview fx --stdin-json` with the following input. Each output amount is an exact string in minor units. Record the authoritative settlement first. Preserve input order for ties and use one sign throughout.

```json
{"lines":[1433,2917,5650],"settled_minor":7894}
```

Run `opendynamics preview fees --stdin-json` with a positive outflow and fee, in minor units. The digest covers the ordered input, policy and computed summary. Only the declared arithmetic and field checks run. Evidence references are supplied by the caller. No account resolution or evidence retrieval occurs. A successful preview can still contain exceptions. Always inspect summary.all_checks_pass. Neither command changes the books.

```json
{"rule":{"company":"example","currency":"EUR","descriptor":"FX_MARKUP_EUR","account":"fees","max_bps":50,"max_fee_minor":500,"gross_cap_minor":200000,"revision":1},"items":[{"id":"p1","version":1,"company":"example","currency":"EUR","descriptor":"FX_MARKUP_EUR","principal":10000,"fee":15,"settled":10015,"evidence_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}
```

## Snapshot settlement review

Use a verified restored copy with originals. Run `opendynamics preview settlements DIR --stdin-json` and supply a rule without rows. Example input follows.

```json
{"company":"dreamhuggers","currency":"GBP","vendor_key":"example","descriptor":"Example","expense_account_id":"office","revision":1,"max_bps":50,"max_fee_minor":50,"gross_cap_minor":100}
```

The scope is all latest unused Revolut legs for one company and currency. The convention assumes negative gross debits with included positive fees. Verify this convention against the source before interpreting results. The report includes sensitive bookkeeping metadata. Protect it like the original books. Candidate means review required. No payments or postings are authorised.

## Maintenance and transport

Roll out server and CLI together for pack v2. New clients sign body_sha256 in request metadata. The previous server rejects unknown metadata. Preserve 88de credentials. Missing signatures on 502, 503 or 504 yield exit 5 with unknown outcome. Inspect state and retry only idempotent requests with the original ID, bytes, options and version. Exit 6 requires investigation. Pause traffic, stop the service via the controller, run backup and verify, then resume. Both backup implementations refuse the active managed service lease. Keep external writers stopped too.

## Review gates

Set TMPDIR, CARGO_TARGET_DIR and npm_config_cache under the assigned disk runner. Set OD_COMMIT to the 12-character source revision and OD_RELEASED_AT to the release timestamp for builds.

From a clean Git checkout with Node 24+, Rust 2024 edition support (tested with rustc 1.101), a C compiler, Git and TypeScript 5.9.3 on PATH, run these commands from the project root.

```sh
node scripts/check-zeo.mjs
npm test
tsc -p apps/web
git diff --exit-code -- apps/web/public
cd engine
cargo fmt --check
cargo build --locked
cargo test --locked
OD_BIN="$CARGO_TARGET_DIR/debug/opendynamics" node parity.mjs
node agent-test.mjs
node http-contract.mjs
node review-test.mjs
node update-test.mjs
cargo build --release --locked
OD_BIN="$CARGO_TARGET_DIR/release/opendynamics" node parity.mjs
```

The Node suite needs a real commit. For an extracted source tree with no history, initialize Git and make a local baseline commit first. Do not replace a real repository's history. Run the two privileged tests separately as described in docs/DEVELOPMENT.md.

The fixture generator uses deterministic UUIDs in its own Node process. It reads the unchanged migration files and generates six reference archives from synthetic books. Normal runs compare both implementations with the checked-in bytes. Only use the --record option when deliberately reviewing and replacing the oracle. The SQL files under engine/sql mirror queries from Books. Check both versions on every query change. The migrations are embedded from their original paths with a separately pinned name and hash list.

Optional isolated Dostoevsky integration from engine/

```sh
bash probe.sh /absolute/path/to/source-archive.zip
```

This verifies the supplied f051 source ZIP hash, extracts three source directories under a private temporary directory, and supplies minimal default-library manifests because that nested Cargo workspace root is absent. It needs Bash, shasum, unzip and the same build toolchain. No external source is added to the app. The test records synthetic journal references, closes and reopens stores, verifies bytes by producer ID and compares snapshots after retry and rebuild. Never point it at real data.

Stress comparison from engine/

```sh
scratch=$(mktemp -d)
node ../scripts/seed-stress-fixtures.ts "$scratch/books"
node bench.mjs "$scratch/books"
```

This starts a new process for each export and checks SHA-256 on every output. It discards one pair and reports five alternating pairs. To measure the prior Node version, run the harness with the original apps/api/src/books.ts in a separate disposable checkout against the same fixture.

The debug and release binaries accept the following offline commands.

| Command | Effect |
|---|---|
| check DIR | Read a current books.sqlite, validate and print its schema fingerprint |
| migrate-copy FILE | Mutate an existing scratch SQLite file in place, including initializing a zero-byte file. It does not make the copy for you. |
| pack DIR FROM TO | Write binary ZIP to stdout for the default company. Redirect only to a fresh private file. |
| backup NEW_DIR | Snapshot the explicit OPENDYNAMICS_DATA directory, copy originals and verify |
| verify BACKUP | Verify hashes, migrate a memory copy and check referenced originals |
| restore BACKUP NEW_DIR | Restore verified originals and database into a new directory |

Backups are unencrypted. Use a fresh path for a backup. Restore to a new directory or a private empty directory. A failed restore into an existing directory can leave partial data there. Keep services stopped until verified. Original bytes stream through disk staging. Reconciliation maps and database verification can still consume substantial memory.

## Review v3 and cutover checks

Settlement rules accept max_settlement_lag_days from 0 through 60 inclusive, default 60. Only isolated invoice and bank pairs within the inclusive forward window qualify. Check the v3 schema and regenerate digests. Distinct CSV and candidate original counts describe one run. A subsequent run always verifies evidence again.

A managed backup requires a stopped service for both database snapshots. The lease and source transactions end before object hashing and copying. Keep all originals in place until verification finishes. There is no controller notification to restart early. Do not use destination existence as a completion signal.

For reports pack the host returns x-od-response-bytes as canonical decimal and x-od-response as the literal prefix v2. followed by base64 Ed25519 over five LF-separated UTF-8 fields without a trailing LF. In order these are ac.zeo.opendynamics.pack.v2, the exact x-od-command header, decimal HTTP status, decimal byte count and lowercase SHA-256 hex. Preserve the ZIP representation and the single signature. Content-Length is optional and must agree if present. Four concurrent staged exports are allowed per host process.

The shared strict-vectors.json corpus exercises JSON syntax before typed decoding. Limit input to 65536 UTF-8 bytes, one value and four nested arrays or objects. Reject repeated decoded keys at any level, unpaired surrogates, floating point and exponents. Validate integer bounds in the receiving domain. File uploads have separate limits.

Run http-contract.mjs in engine after building. Each http-cases.json row contains surface, method, path, status, expected JSON subset and optional headers and body. The harness runs fresh directories for both launchers. OD_BIN selects a replacement candidate. The default binary launches the compatibility server. Run the additional native comparison from engine with a separate target as follows.

```sh
cargo build --locked --features native-contract --target-dir "$CARGO_TARGET_DIR/native"
OD_NATIVE_BIN="$CARGO_TARGET_DIR/native/debug/opendynamics" node http-contract.mjs
OD_NATIVE_BIN="$CARGO_TARGET_DIR/native/debug/opendynamics" node native-write-test.mjs
cargo test --locked --features native-contract
node lab/sequence.mjs
node lab/mixed.mjs
```

Only run the native host via the contract harnesses. They require a private disposable directory with a marker, launch the server with an empty executable search directory, and supply synthetic credentials. Node is still the independent driver. The feature is unsuitable for real books. It accepts only the fixture P-256 credential layout, local recovery and three signed commands against pre-initialized devices and books. It has no enrollment, real authenticator attestation, IPv6, owner UI or full route parity. Existing profiles, pairing and web manifest updates stay on the compatibility host. Never install the SQL draft.

### Native transport and recovery

See [ROUTES.md](ROUTES.md) for the remaining compatibility gates. Rebuild with node lab/routes.mjs from engine after reviewing server or command changes. Use --check in validation. The native host requires exclusive access to its disposable directory. Never open it with a compatibility host, independent JSON writer or reset-passkeys process. Its recovery intent must be completed by the same native host. If the store conflicts with an intent, preserve the directory and investigate.

The Linux x86-64 isolation test needs Bubblewrap and the shared libraries listed in lab/node-free.sh. The driver runs outside the private mount namespace. The service sees only the native executable, its loader and libraries, temporary storage, devices and the marked test directory. The test uses the host network on loopback. Disable core dumps for the deliberate crash checks.

```sh
ulimit -c 0
export OD_TEST_BINARY="$CARGO_TARGET_DIR/native/debug/opendynamics"
export OD_NATIVE_BIN="$PWD/lab/node-free.sh"
node http-contract.mjs
node native-write-test.mjs
node recovery-crash.mjs
unset OD_NATIVE_BIN OD_TEST_BINARY
node lab/routes.mjs --check
```

A signed command still needs a fresh transport nonce on retry. Retry identical business bytes with the original request ID, options and version. Never assume that losing an HTTP response cancels an accepted write.

### Bank fee evidence and profiling

Imports retain original bytes and revision hashes. Blank Fee is accepted only for PENDING and REVERTED. For those two excluded states the frozen SQL integer stores a compatibility zero. It is not evidence of a reported zero. Always use the original CSV and content digest to determine fee presence. Other blank fees reject the whole file. Check provider column semantics on a sanitized statement before using real exports. Hot reads reuse a bounded per-process index. Audit packs and settlement reviews check sources independently.

Profile disposable data from engine. The Linux sync counter forwards real flushes. Do not preload it in a service. startup.mjs prints only timing and counts.

```sh
node lab/fees.mjs
work=$(mktemp -d)
cc -shared -fPIC lab/sync-count.c -ldl -o "$work/count.so"
SYNC_PROBE="$work/count.so" node lab/startup.mjs
```

### Reading a settlement review

Preview v4 is an NDJSON stream. Protect stdout and temporary storage like the original books. Verify the command exits successfully. Read each LF-terminated item as bytes and include the LF in a running SHA-256 hash. All rows are sorted by import digest and upstream ID. Each includes a decision and its source references. A blank original Fee yields a null fee and an exception. Never infer an embedded fee. The gross debit convention is a scenario for review pending validation against the export format.

Require exactly one final summary, no trailing bytes, preview_only true, authorized false, schema ac.zeo.opendynamics.settlement-review/v4, total_rows equal to the item count, and full_rows_sha256 equal to the item hash. The outer digest covers the compact UTF-8 manifest object in emitted field order without a trailing LF. Preserve integer lexemes, including large rule bounds. Do not round via JavaScript Number. These hashes detect incomplete or inconsistent streams. They confer no authority or proof of authorship. Discard the stream on any failure.

### WAL experiment

Run node lab/mixed.mjs in engine on a disposable runner. The first two arms use identical single-company count queries, with the draft watermark triggers removed or present. The third polls the indexed watermark. Each tests 32 and 1000 pages. Each run has four readers, one writer and an overlapping snapshot. The delay shim packaged alongside the source may be used for this isolated Linux test only. Keep both the no-delay run and the instrumented run. This draft deliberately bypasses the live migration loader and uses synthetic data.

Edit the browser under apps/web/src. All 13 browser modules are generated by TypeScript 5.9.3 with strict checking. Commit the public JavaScript alongside its source.
