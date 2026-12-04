"""Real-PG Council M1/M2 cases for an admitted NEW synthetic database.

Not unittest auto-discovery and never a local/default-cluster fallback. The
independent ENG controller supplies the already-admitted company store, exact
migration bytes and remaining-E budget. Use a dedicated schema-control database;
this function leaves immutable fixture history and does not drop/reset anything.
"""
from fixture_checks import require_fixture
from zeoerp.persistence import PsqlStatementError, PsqlStore, SCHEMA_SHA256, _GUARD, _copy_payload


_TABLES = (
    "zeoerp_schema_history", "zeoerp_company", "zeoerp_original_versions",
    "zeoerp_business_operations", "zeoerp_effect_claims", "zeoerp_effect_outcomes",
    "zeoerp_submission_attempts", "zeoerp_field_proposals", "zeoerp_review_versions",
    "zeoerp_item_heads", "zeoerp_evidence_links", "zeoerp_catalogue_decisions",
    "zeoerp_audit_attempts", "zeoerp_effect_resolutions",
)


def run_new_disposable_schema_cases(store: PsqlStore, migration_bytes: bytes, remaining_budget):
    """Actual SQL assertions, not permission/custody/complete workflow acceptance."""
    records = []
    store.initialize_company(migration_bytes=migration_bytes, timeout=remaining_budget())
    company = store._target.company_id  # Controller-only harness, never request data.

    def execute(script):
        data = _copy_payload({"company_id": company, "schema_sha256": SCHEMA_SHA256})
        return store._execute(data + _GUARD + script, timeout=remaining_budget())

    def expect_text(script, expected):
        actual = execute(script).decode("utf-8").strip()
        require_fixture(actual == expected, lambda: ("actual PG state differs", actual, expected))

    def expect_refusal(script, states):
        try:
            execute(script)
        except PsqlStatementError as error:
            exit_code, sqlstate = error.exit_code, error.sqlstate
            require_fixture(exit_code == 3 and sqlstate in states, lambda: (
                "not the intended PostgreSQL constraint refusal", exit_code, sqlstate))
            return sqlstate
        raise AssertionError("forbidden PostgreSQL transaction committed")

    # Fixed source identifiers only; no SQL identifier comes from the request.
    names = ",".join("'" + name + "'" for name in _TABLES)
    count = str(len(_TABLES))
    expect_text(b"SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n "
                b"ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') "
                b"AND c.relname LIKE 'zeoerp_%';", count)
    catalog = ("SELECT count(DISTINCT c.relname) FROM pg_catalog.pg_class c "
        "JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace "
        "JOIN pg_catalog.pg_trigger t ON t.tgrelid=c.oid "
        "JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid "
        "WHERE n.nspname='public' AND c.relname IN (" + names + ") "
        "AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') "
        "AND t.tgtype=34 AND p.proname='zeoerp_immutable';")  # BEFORE + TRUNCATE, statement.
    expect_text(catalog.encode(), count)
    execute(b"""
INSERT INTO zeoerp_original_versions
    (company_id,document_id,version,blob_id,blob_version,stored_sha256,byte_count,provenance_ref)
    SELECT value::jsonb->>'company_id','schema-control-original',1,'schema-only-blob','v1',
           repeat('a',64),7,'synthetic-schema-control-only' FROM zeoerp_input;
INSERT INTO zeoerp_item_heads (company_id,item_id,current_review_revision)
    SELECT value::jsonb->>'company_id','schema-control-item',1 FROM zeoerp_input;
INSERT INTO zeoerp_review_versions
    (company_id,item_id,revision,decision_id,principal_ref,authority_ref,reason,
     document_kind,issue_date,gross_minor,currency,currency_scale,money_policy_version)
    SELECT value::jsonb->>'company_id','schema-control-item',1,'schema-review-1',
           'synthetic-principal','synthetic-authority','schema constraint control',
           'invoice',DATE '2026-10-31',1234,'EUR',2,'synthetic-policy' FROM zeoerp_input;
INSERT INTO zeoerp_evidence_links
    (company_id,item_id,review_revision,document_id,document_version,role)
    SELECT value::jsonb->>'company_id','schema-control-item',1,'schema-control-original',1,'primary'
    FROM zeoerp_input;
""")
    state_sql = b"""
SELECT concat((SELECT current_review_revision FROM zeoerp_item_heads), ':',
              (SELECT max(revision) FROM zeoerp_review_versions), ':',
              (SELECT count(*) FROM zeoerp_original_versions));
"""
    expect_text(state_sql, "1:1:1")
    for name in _TABLES:
        actual = expect_refusal(("TRUNCATE TABLE public." + name + " CASCADE;").encode(), {"Z1001"})
        expect_text(state_sql, "1:1:1")
        records.append({"case": "M1_truncate_" + name, "sqlstate": actual, "retained": "1:1:1"})

    def review_sql(revision):
        # Revision is an internal fixture constant, not an external parameter.
        require_fixture(revision in (2, 3))
        return ("""
INSERT INTO zeoerp_review_versions
    (company_id,item_id,revision,previous_revision,decision_id,principal_ref,authority_ref,
     reason,document_kind,issue_date,gross_minor,currency,currency_scale,money_policy_version)
    SELECT value::jsonb->>'company_id','schema-control-item',%d,%d,'schema-review-%d',
           'synthetic-principal','synthetic-authority','retained correction reason',
           'invoice',DATE '2026-10-31',1234,'EUR',2,'synthetic-policy' FROM zeoerp_input;
INSERT INTO zeoerp_evidence_links
    (company_id,item_id,review_revision,document_id,document_version,role)
    SELECT value::jsonb->>'company_id','schema-control-item',%d,'schema-control-original',1,'primary'
    FROM zeoerp_input;
""" % (revision, revision-1, revision, revision)).encode()

    state = expect_refusal(review_sql(2), {"Z1002"})
    expect_text(state_sql, "1:1:1")
    records.append({"case": "M2_review_ahead_of_head", "sqlstate": state, "retained": "1:1:1"})
    head_two = b"UPDATE zeoerp_item_heads SET current_review_revision=2 WHERE current_review_revision=1;"
    execute(head_two + review_sql(2))  # Head-first is valid when final transaction agrees.
    expect_text(state_sql, "2:2:1")
    state = expect_refusal(review_sql(3), {"Z1002"})
    expect_text(state_sql, "2:2:1")
    records.append({"case": "M2_next_review_without_head", "sqlstate": state, "retained": "2:2:1"})
    execute(review_sql(3) + b"UPDATE zeoerp_item_heads SET current_review_revision=3 WHERE current_review_revision=2;")
    expect_text(state_sql, "3:3:1")  # Review-first is also valid.
    records.append({"case": "M2_atomic_both_orders", "head": 3, "latest_review": 3})
    return {"scope": "REAL_PG_SCHEMA_M1_M2_ONLY_NOT_A1_A8", "cases": records}


def _read_controller_file(fd, limit):
    """Read-only inherited controller FD; never request argv/env/DSN lookup."""
    import fcntl
    import os
    import stat
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or (fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE) != os.O_RDONLY:
        raise ValueError("controller fixture file must be a read-only regular descriptor")
    raw = os.pread(fd, limit + 1, 0)
    after = os.fstat(fd)
    if len(raw) > limit or (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns) != (
            after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
        raise ValueError("controller fixture file is oversized or unstable")
    return raw


def main():
    """Fixed fixture argv; FD3 binding and FD4 expected hash are Root-owned.

    The inherited descriptors are not an authority issuer. The actual admitted
    producer must bind them, source/tool pins and same native T0/E before launch.
    """
    import re
    import time
    import traceback
    from zeoerp.persistence import ControllerDatabase, PsqlTool
    from zeoerp.serialization import canonical_json, load_canonical_json, require_sha256
    try:
        expected = _read_controller_file(4, 128).decode("ascii").strip()
        raw = _read_controller_file(3, 65536)
        require_sha256(raw, expected)
        binding = load_canonical_json(raw)
        if (type(binding) is not dict or binding.get("schema") != "zeoerp-pg-schema-controls/v1" or
                binding.get("scope") != "synthetic-schema-controls"):
            raise ValueError("admitted synthetic schema-control binding required")
        times = []
        for key in ("T0_epoch", "E_epoch", "work_stop_epoch"):
            text = binding[key]
            if type(text) is not str or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", text):
                raise ValueError("native clock values must be explicit decimal strings")
            times.append(float(text))
        t0, end, stop = times
        if not t0 <= time.time() < stop <= end - 390 or not 0 < end - t0 <= 1800:
            raise ValueError("same native lifecycle deadline and PG cleanup reserve required")
        def budget():
            remaining = stop - time.time()
            if remaining <= 0:
                raise TimeoutError("source work deadline")
            return min(60, remaining)
        target = ControllerDatabase(**binding["company_database"])
        tool = PsqlTool(**binding["psql_tool"])
        # Source tree layout is explicit in this controller-only test entry;
        # the product transport receives pinned resource bytes, never this path.
        from pathlib import Path
        migration = Path(__file__).resolve().parents[2] / "migrations/001_receipt_evidence.sql"
        report = run_new_disposable_schema_cases(PsqlStore(target, tool), migration.read_bytes(), budget)
        report.update(source_head=binding["source_head"], source_tree=binding["source_tree"],
                      status="PASS_SCHEMA_CONTROLS", T0_epoch=binding["T0_epoch"],
                      E_epoch=binding["E_epoch"], work_stop_epoch=binding["work_stop_epoch"])
        print(canonical_json(report).decode(), end="", flush=True)
        return 0
    except Exception as error:
        detail = {"status": "FAIL_SCHEMA_CONTROLS", "error_type": type(error).__name__,
                  "sqlstate": getattr(error, "sqlstate", None),
                  "psql_exit": getattr(error, "exit_code", None),
                  "frames": [{"function": frame.name, "line": frame.lineno}
                             for frame in traceback.extract_tb(error.__traceback__)[-3:]]}
        print(canonical_json(detail).decode(), end="", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
