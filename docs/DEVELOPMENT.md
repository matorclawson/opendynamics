# Developer entry points

Start with `make help`. Use `make help-all` for every public target and its
purpose. The root Makefile is the single entry point; it never includes `.env`
and does not start a live service implicitly.

## Prerequisites and setup

The reproducible build profile is Linux, Python **3.12.13**, uv **0.12.2**, Git
and make. `make doctor` reports PASS or FIX for tool versions, every installed
package pin in both hash locks, the main-push guard and TLS reachability to the
fixed PyPI index required by setup. It installs nothing, imports no application
or dependency code, writes no bytecode and never loads or prints environment
values. No credential environment variables, named volumes, PostgreSQL server,
provider connection or listening service are required by the synthetic gate.
Real hosting has separate injected authority, private storage and Broker
contracts; doctor does not probe private accounts or claim live admission.

On the admitted Linux build host, `make setup` creates `.venv` and installs
`requirements.lock` plus `requirements-dev.lock` with required hashes and binary
wheels only. The runtime lock remains unchanged. Development tools are Ruff
0.14.6, mypy 1.18.2, mypy-extensions 1.1.0 and pathspec 0.12.1; typing-extensions
is already pinned by the runtime lock. Missing or different tools are reported
as fixes, not silently installed by doctor. The Makefile supports `PYTHON`,
`BOOTSTRAP_PYTHON` and `UV` executable overrides. Do not put credentials in them.

The Mac mini is an editing/coordination host: help, doctor and the lightweight
hook are permitted there; setup, builds, test suites, gates and demos execute
only on the admitted Linux route. The old ENG-UK venue is not presumed available.
Private GitHub Actions are not a qualifying gate. Request the existing owner-run
Linux gate with the exact branch commit or verified source bundle.

## Ordered gate

`make verify` runs these phases sequentially, including when invoked with `-j`:

1. `format-check`: all tracked Python files must have no trailing whitespace or
   ambiguous indentation. This is the documented formatting policy; it checks
   without rewriting source. It does not claim Black/Ruff formatter conformance.
2. `lint`: pinned Ruff fatal syntax, invalid control-flow and undefined-name
   rules (E9, F63, F7, F82) across source, tests, examples and developer scripts.
3. `typecheck`: pinned mypy checks the typed Python source and developer scripts
   with Python 3.12 semantics. Missing third-party stub packages are ignored;
   unannotated legacy function bodies are not claimed to be fully typed. No
   blanket source error suppression or success-on-failure wrapper is used.
4. `test`: the entire existing root unittest suite, including real in-process
   SDK ClientSession/server/Core-adapter roundtrips and developer-tool tests.
   The suite does not call providers or listen on a network service.

`make check-domain` remains the focused domain test shortcut, not a replacement
for the complete gate. This branch is based on canonical main, independently
of draft PR12 receipt integration: its separate receipt suite and review state
must be retained when that branch is eventually integrated, never silently lost.

## Hook installation

`make hooks` installs the tracked `scripts/pre-push` into Git's effective hook
location, including an explicitly configured `core.hooksPath`. It refuses to
overwrite any different hook or symlink, so an existing governance hook must be
composed by its owner. Do not bypass it with a different Git identity, transport,
`--no-verify` or configuration override. Exact repeat installation is idempotent;
concurrent installation uses exclusive creation. `make doctor` verifies the
installed bytes and executable bit, not just a filename or marker.

The hook reads Git's destination ref records and refuses **every** update to
`refs/heads/main`, including force updates, deletions and a differently named
local source branch pushed to main. Work branches and tags are permitted. It
runs no build, tests, network request or gate. The authorized merger uses its
own established landing route; this repository supplies no bypass switch.

## Build, demo, release and cleanup

`make build` compiles source into `.build/pycache`, never source directories.
This is a compilation check, not a wheel, release or installed ERP product.
`make run` executes the existing seven-tool MCP demo with in-memory data and
explicit synthetic approval. It is not a live finance service or WhatsApp demo.

`make release` deliberately refuses with an actionable explanation: canonical
main has no admitted release publisher or independent financial UI installer.
It does not invent a tag, upload, deployment or product-acceptance claim. The
separate digital-business plan defines the proposed future installer; this
Makefile does not represent it as built. Normal changes use a work branch, PR,
two independent readers, Architect signature and the authorized merger.

`make clean` only removes known generated Python cache files under `.build`;
it refuses symlinks or unexpected content and never deletes evidence,
credentials, databases, `.venv` or ignored user folders. It is never called by
setup, doctor or verify.
