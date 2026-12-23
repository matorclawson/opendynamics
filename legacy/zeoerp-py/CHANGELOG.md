# Changelog

User-visible changes are grouped by month, newest first. There are no release
tags yet. This history describes changes integrated into the default branch;
work on other branches is not presented as a delivered feature.

## Status

As of November 20, 2026, ZEOERP is an experimental Python ERP backend for
company-scoped catalogs, inventory, customers, and orders. It provides a durable
SQLite commerce journal, a spreadsheet projection adapter, and seven MCP tools.

- **Activity:** active development; the latest integrated functional change was
  November 15, 2026. The latest integration was November 17, 2026, changing the
  verification workflow. No releases yet.
- **Available today:** source implementations and synthetic tests for explicit
  order approval, stock reservation, fulfillment, cancellation, replay after
  restart, spreadsheet synchronization, and configurable shipping notices.
- **Limits:** there is no delivered finance UI, posted general ledger, annual
  accounting package, or filing automation. The included demonstrations do not
  establish a deployed service, authenticated live integration, customer
  delivery, or production readiness. Receipt intake remains outside the
  integrated default branch.
- **Check it:** use the Python version and hashed dependencies documented in
  the README, run `make setup`, then `make verify` in a supported Linux
  environment. Verification runs synthetic tests, including real SDK
  client/server exchanges with in-process transport; it does not call live
  providers or start a listening service. Read the contracts in `docs/` for
  approval, projection, and delivery semantics.

## Unreleased

- Add versioned receipt money conformance cases and run them in repository verification.
- Integrate the preserved receipt evidence library and include its component suite in verification.
- Add local per-company SQLite books with a chart of accounts, balanced immutable journal posting, exact reversals, dated reports, and CSV exports.
- Add a local expense workspace for document import, owner-reviewed posting, linked expense reporting, and private accountant export.
- Add a pinned native Linux ARM64 archive and repeatable systemd install and uninstall commands that retain private books.

## 2026-11

### Added

- A channel-neutral commerce domain with company-bound customers and orders,
  explicit currencies, integer minor-unit prices, and a durable SQLite journal.
  Messaging channels can share business rules without becoming customer identity
  or authorization by themselves.
- Draft orders, exact-version approval, reservation, fulfillment, cancellation,
  stock checks, and customer order history. Drafts do not reserve inventory;
  confirmed reservations survive restart and concurrent stock checks are
  serialized.
- A spreadsheet backend with snapshot reads, bounded batch writes, and readback
  confirmation. Catalog, customer, order, and stock projections can be checked
  against the journal while preserving the administrator's status field.
- Seven MCP commerce tools using the Core adapter and official SDK, with closed
  input and output schemas, explicit host/origin configuration, and an injected
  caller authority interface. In-process examples and native SDK tests exercise
  ordering without live provider access.
- A durable shipping-status poller and configurable notice route. An authorized
  shipped status records fulfillment separately from the outbound notice, and
  repeated polls share the original dispatch claim across restarts.
- A hosted service factory and a one-poll command that compose the commerce,
  spreadsheet, and notice adapters. Configuration and authority are supplied
  explicitly; construction does not discover credentials or start a service.
- Receiving adapters for verified customer calls and bounded administrator
  capabilities, with synthetic tests for approval, expiry, revocation, and
  privilege separation. Integrators must supply their own admitted issuer and
  caller composition.

### Changed

- Replaced the early channel-specific ordering prototype with a channel-neutral
  identity and authority contract. The journal format changed; an existing
  prototype journal is refused instead of being silently reinterpreted.
- Standardized tool results so callers distinguish a committed domain operation
  from a pending spreadsheet projection. A successful adapter response alone
  does not mean every related row is current or a message was delivered.
- Made shipping notices configurable for the selected channel and separated
  customer destination verification from editable spreadsheet values.
- Pinned the Python dependency environment with hashes for reproducible
  installation and verification.

### Fixed

- Exact replays retain their original business result; changed payloads and
  conflicting transitions are refused. Projection retries do not repeat a
  committed inventory transition.
- Order status remains pending until the current order, customer, and related
  inventory projections are confirmed, so an older successful row write does
  not hide incomplete synchronization.
- Notice outcomes remain available when a later spreadsheet projection fails.
  A post-send error does not falsely imply that fulfillment or sending rolled
  back, and an uncertain notice is not automatically resent.
- Spreadsheet requests validate cell values and enforce the adapter's request
  and response bounds, helping callers identify incomplete reads and held
  results instead of treating them as confirmed synchronization.

### Security

- Added receiving-side checks that bind customer requests to the company,
  action, arguments, and expiry, and bind order confirmation to the exact draft
  and approval evidence. Context labels alone do not grant access.
- Added bounded administrator capability verification and separation from
  customer permissions, with revocation and expiry checks on subsequent use.
- Hardened transport header validation and constrained any explicit
  missing-origin option; invalid or duplicated origin headers are refused.
- Required independently verified, current customer routing before a shipping
  notice can claim fulfillment or dispatch.

### Removed

- Removed the early prototype's channel-specific prompt and recovery interfaces
  when the channel-neutral commerce contract replaced them. Integrations use
  the current domain and tool result contracts instead.
- Removed the repository's GitHub Actions verification workflow; this does not
  remove the synthetic verification suite.

## 2026-10

### Added

- Created the repository and its initial README on October 24, 2026. No runnable
  commerce implementation was integrated during this month.
