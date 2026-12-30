# Developing OpenDynamics

Rules and pitfalls that the code does not show by itself. `npm test` is the gate (see the [README](../README.md)).

## Rules

- **No deployment's address in this repository.** No domain is a default in code, configuration or examples. Use
  `example.com`, `localhost` or explicit configuration.
- **A rollback never discards bookkeeping.** This is a ledger: entries lost by restoring an older database cannot be
  recreated. The upgrade restores books automatically only when, after switching releases, the new version fails to start
  or fails its health check. A manual rollback,
  if one is added, must either roll back code that works with the current database or require the owner to confirm a
  backup they exported first. It must never revert the database silently.
- **One command.** Everything an operator runs is a subcommand of `opendynamics`.
- **Paths live under `ac.zeo`.** Add no new location outside it. The old `~/.opendynamics` folder is still read until
  `migrate-paths` has moved it.
- **Every material change has a `CHANGELOG.md` entry** under `[Unreleased]`, in the same pull request, written for
  people who use the software: no internal names, hosts or local paths.

## Before asking for review

Check `git status --short` for untracked files, then run the tests from a fresh clone of the commit. An untracked file can
make local tests and screenshots pass while the pushed commit is broken.

## Tests that need root

Some tests in `apps/api/test` are skipped unless they run as root. Any change to code that runs as root needs a test for a
planted link or tampered file, run as root and shown to fail on the old code. A throwaway container does this without
root on your machine:

```sh
COPYFILE_DISABLE=1 tar --no-xattrs --exclude .git -cf - . | docker run --rm -i --network none node:24.24.0-bookworm sh -c '
  mkdir /app && tar --no-same-owner -xf - -C /app && chmod -R a+rX /app && cd /app &&
  git init -q && git add -A && git -c user.name=test -c user.email=test@example.com commit -qm test && npm test'
```

Use the full image: the release build needs `git`. The `chmod` matters when your umask is restrictive, because some tests
drop to another user who must be able to read the files. The same applies to a clone made with `mktemp -d`.

## Browser capture pitfall

In headless Chromium, a Playwright `locator.click()` at a 390×844 viewport that has to scroll to its button can report
success while the page receives no pointer events (seen on the invoice page with Playwright 1.63; cause unproven). Call
`scrollIntoView` first, wait about 500 ms, then click.

## Search and Dostoevsky

Search is a small in-memory ranking in the browser (`apps/web/public/shell/search.js`) over the documents and bank rows
already loaded. There is no search index, archive store or memory store, and no dependency on Dostoevsky.
`packages/vault` is an empty placeholder. SQLite is the authority for the books; anything indexed from it must be
rebuildable. When the vault or full-text search over originals is built, evaluate the latest qualified
[Dostoevsky](https://github.com/rodriveracom/dostoevsky) release first.
