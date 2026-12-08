# ZeoERP conformance contracts v1

Run `make check-contracts` on an admitted Linux build host. The full
`make verify` target includes these cases. The reference driver delegates to
ZeoERP's existing Python money and canonical JSON modules.

Cases live in `cases/<domain>/<nnn>-<slug>.json`. Each case declares `contract`
as `v1` and lists its operations under `covers`. Drivers read one JSON object
per line and write one UTF-8 reply per request in order, ending each with a single LF.
JSON field names must be unique. A literal carriage return in a reply is invalid. A step either names its
complete expected result in `expect` or names an error code in `error`. Error
messages can vary by implementation. A `{"switch": true}` step ends the first
driver process and runs the remaining steps in the second. Receipt money is
stateless, so the switch does not transfer a database or process state.

To compare an additional driver with the reference, supply both commands:

```sh
PYTHONPATH=src .venv/bin/python -B contracts/v1/run.py \
  --engine 'python=.venv/bin/python -B contracts/v1/drivers/python.py' \
  --engine 'candidate=./candidate-driver'
```

The runner tests cases without a switch once per driver. It tests cases with a
switch for every ordered pair of drivers, including switching to a new process
of the same implementation.

## Receipt money

- `erp_money_parse` takes a decimal string in `amount`, a three-letter
  `currency`, a `policy_version` and an object of declared `scales`.
- `erp_money_totals` takes an `amounts` array. Each entry supplies
  `minor_units` as a canonical decimal integer string, `currency`, `scale`
  and `policy_version`.

A valid reply has `ok: true` and a `result` object containing the exact JSON
string in `canonical`. Canonical JSON uses sorted keys, UTF-8, compact
separators and a final LF. The driver returns `ok: false` and `error: "invalid"`
for a rejected request. Errors may include a string `message`. Each reply carries either a result or an error. Tests use fictional values and require no database,
network access or credentials.

## Receipt JSON

- `erp_receipt_json_encode` takes a JSON `value` and returns the canonical
  UTF-8 text in `canonical` and the lowercase SHA-256 of those exact bytes.
- `erp_receipt_json_check` takes `stored_hex` as lowercase byte pairs. Hex
  preserves arbitrary stored bytes, including invalid UTF-8. The driver
  returns the same fields only when the supplied bytes are already canonical.

Receipt JSON accepts integer numbers and uses strings for decimal quantities.
Verification rejects duplicate fields, a byte order mark, noncanonical
escaping or spacing, and invalid UTF-8. The switch case hands the same
synthetic bytes to a fresh driver process without opening a store.

## Reviewed receipt fields

`erp_reviewed_receipt_fields` validates a `fields` object with `kind`,
`issue_date`, `gross`, `net`, `tax`, and `credit_for`. Dates use
`YYYY-MM-DD`. Amounts use the same money objects as `erp_money_totals`.
`credit_for` is an exact item reference with `company_id`, `item_id`, and
`revision`. Missing dates, amounts, and credit references use JSON null.

The result includes the normalized kind and date, decimal strings for supplied
amounts, null for unknown amounts, the exact credit reference, and the ordered list
of unresolved reasons.
The driver checks fields only. It does not look up credit references or decide
whether an item is ready for publication.

## Receipt catalogue preflight

`erp_receipt_catalogue_preflight` takes a `review` object with the exact
`item` reference, reviewed `fields`, the primary original's
`original_company`, and a `previous` item reference or null. It also takes
a separate `catalogue` object with its own exact `item`, `state`, and
`duplicate_state`. The driver constructs a primary evidence link using
synthetic identifiers and returns the domain's ordered `blockers` list.
The case tests inclusion rules. Approval, storage, and publication require
separate authority.
