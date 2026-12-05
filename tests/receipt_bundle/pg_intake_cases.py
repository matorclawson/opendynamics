"""Real-PG intake/nonce cases for an admitted, NEW business fixture database.

This helper is not auto-discovered, does not start a server or issue authority,
and is NOT a substitute for actual Core/Runtime authentication. The independent
controller injects its explicitly admitted synthetic authority factory, original
namespace and shared remaining-E budget. Never reuse the schema-control DB.
"""
from fixture_checks import require_fixture
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from zeoerp.authorization import AuthorizationRefused, BusinessRequest
from zeoerp.persistence import PsqlStatementError, _GUARD
from zeoerp.serialization import canonical_json, sha256_bytes


def run_new_disposable_intake_cases(store, *, initial_schema, workflow_schema,
                                    originals, authority_factory, remaining_budget):
    """Factory(current_store, request, nonce, rendezvous) -> (adapter, opaque context).

    For the race ONLY, the controller's synthetic policy callback rendezvous
    waits AFTER both real same-ledger nonce lookups. This proves the unique
    transaction claim, rather than serial verifier calls, decides the winner.
    Contexts stay in memory; no authority or credential is returned as evidence.
    """
    store.initialize_company(migration_bytes=initial_schema, timeout=remaining_budget())
    store = store.apply_workflow_schema(workflow_schema, timeout=remaining_budget())
    company = store._target.company_id
    raw = b"%PDF-1.4\nSynthetic ERP receipt, not customer or tax evidence.\n"
    provenance = "independent-synthetic-fixture-v1"

    def request(document, key, data=raw):
        return BusinessRequest(company, "document.submit", document, 0, key,
            canonical_json({"document_id": document, "version": 1,
                "sha256": sha256_bytes(data), "byte_count": len(data), "provenance_ref": provenance}))

    def submit(req, nonce, data=raw, rendezvous=None):
        adapter, context = authority_factory(store, req, nonce, rendezvous)
        return store.submit_original(req, raw_context=context, authority=adapter,
            originals=originals, original_bytes=data, provenance_ref=provenance,
            timeout=remaining_budget())

    def counts():
        result = store._execute(store._data({}) + _GUARD + b"""
SELECT concat((SELECT count(*) FROM zeoerp_original_versions),':',
              (SELECT count(*) FROM zeoerp_effect_claims),':',
              (SELECT count(*) FROM zeoerp_submission_attempts));
""", timeout=remaining_budget())
        return result.decode().strip()

    req = request("receipt-a", "intake-a")
    first = submit(req, "intake-first")
    require_fixture(first["status"] == "committed" and first["retry"] is False)
    require_fixture(counts() == "1:1:1")
    retried = submit(req, "intake-fresh-authority-retry")
    require_fixture(retried["status"] == "committed" and retried["retry"] is True)
    require_fixture(retried["result"] == first["result"] and counts() == "1:2:2")
    try:
        submit(req, "intake-first")
    except AuthorizationRefused:
        pass
    else:
        raise AssertionError("consumed authority replay was accepted")
    require_fixture(counts() == "1:2:2")

    changed = raw + b"different bytes\n"
    conflict = submit(request("receipt-a", "intake-a", changed), "changed-payload", changed)
    require_fixture(conflict["status"] == "refused" and conflict["reason"] == "business_payload_conflict")
    require_fixture(counts() == "1:3:3")
    # Same bytes with another business identity are retained as a separate
    # document; later review, not content hashing, resolves economic duplicates.
    distinct = submit(request("receipt-b", "intake-b"), "same-bytes-distinct-document")
    require_fixture(distinct["status"] == "committed" and counts() == "2:4:4")
    require_fixture(distinct["result"]["sha256"] == first["result"]["sha256"])
    require_fixture(distinct["result"]["document_id"] != first["result"]["document_id"])

    race_req = request("receipt-race", "intake-race")
    rendezvous = Barrier(2, timeout=min(20, remaining_budget()))
    def race():
        try:
            return submit(race_req, "simultaneous-unused-nonce", rendezvous=rendezvous)
        except PsqlStatementError as error:
            require_fixture(error.exit_code == 3 and error.sqlstate == "Z2002")
            return {"status": "unique_claim_refused"}
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(race), pool.submit(race)]
        race_results = [future.result(timeout=remaining_budget()) for future in futures]
    require_fixture(sorted(value["status"] for value in race_results) == ["committed", "unique_claim_refused"])
    require_fixture(counts() == "3:5:5")
    return {"scope": "REAL_PG_INTAKE_AND_UNIQUE_NONCE_ONLY_NOT_A1_A8",
        "cases": ["original_and_attributable_submission", "fresh_authority_stable_retry",
                  "consumed_authority_refusal", "changed_payload_refusal",
                  "same_bytes_distinct_document", "two_preflight_successes_one_atomic_effect"],
        "final_counts": counts()}


def run_review_cas_cases(store, *, originals, authority_factory, remaining_budget):
    """Continue the intake fixture with real review CAS/history assertions.

    Requires the preceding intake cases, same schema2 store, and a controller
    policy that explicitly admits synthetic review and its human approver.
    Nothing here issues authority or substitutes an actor label for approval.
    """
    from datetime import date
    from zeoerp.documents import ItemRef, OriginalRef, ReviewedFields, DocumentKind
    from zeoerp.money import Money
    from zeoerp.review import EvidenceLink, EvidenceRole, ReviewRecord
    from zeoerp.persistence import _review_payload
    company = store._target.company_id
    raw = b"%PDF-1.4\nSynthetic ERP receipt, not customer or tax evidence.\n"
    digest = sha256_bytes(raw)
    original = OriginalRef(company, "receipt-a", 1, "sha256-v1-" + digest, digest, len(raw))
    evidence = (EvidenceLink(original, EvidenceRole.PRIMARY),)
    initial = ReviewedFields(DocumentKind.INVOICE, date(2026, 10, 31), Money(1234, "EUR", 2, "fixture-v1"))
    corrected = ReviewedFields(DocumentKind.INVOICE, date(2026, 10, 31), Money(1250, "EUR", 2, "fixture-v1"))

    def review(expected, fields, decision, key, nonce, rendezvous=None):
        item = ItemRef(company, "reviewed-item-a", expected+1)
        previous = None if expected == 0 else ItemRef(company, item.item_id, expected)
        record = ReviewRecord(item, fields, evidence, decision, "preflight", "preflight",
                              "synthetic attributable correction", previous)
        req = BusinessRequest(company, "review.record", item.item_id, expected, key,
                              canonical_json(_review_payload(record)))
        adapter, context = authority_factory(store, req, nonce, rendezvous)
        return store.record_review(req, raw_context=context, authority=adapter, originals=originals,
            fields=fields, evidence=evidence, decision_id=decision, reason=record.reason,
            timeout=remaining_budget())

    first = review(0, initial, "review-first", "review-initial", "review-initial-nonce")
    require_fixture(first["status"] == "committed" and first["result"]["review_revision"] == 1)
    rendezvous = Barrier(2, timeout=min(20, remaining_budget()))
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(review, 1, corrected, "review-race-"+str(n),
            "review-race-key-"+str(n), "review-race-nonce-"+str(n), rendezvous) for n in (1, 2)]
        replies = [future.result(timeout=remaining_budget()) for future in futures]
    require_fixture(sorted(value["status"] for value in replies) == ["committed", "refused"])
    refused = next(value for value in replies if value["status"] == "refused")
    require_fixture(refused["reason"] == "stale_review_version")
    observed = store._execute(store._data({}) + _GUARD + b"""
SELECT concat((SELECT current_review_revision FROM zeoerp_item_heads WHERE item_id='reviewed-item-a'),':',
              (SELECT count(*) FROM zeoerp_review_versions WHERE item_id='reviewed-item-a'),':',
              (SELECT count(*) FROM zeoerp_review_versions WHERE item_id='reviewed-item-a'
               AND reason='synthetic attributable correction'),':',
              (SELECT count(*) FROM zeoerp_audit_attempts
               WHERE action='review.record' AND outcome='refused' AND reason_ref='stale_review_version'));
""", timeout=remaining_budget()).decode().strip()
    require_fixture(observed == "2:2:2:1")
    # The unique decision constraint is a REAL statement failure, not a mocked
    # stderr response. Its transaction must roll back the head and retain a
    # separate failed nonce/outcome/audit without repeating the review.
    try:
        review(2, corrected, "review-first", "review-constraint-failure", "review-failed-nonce")
    except PsqlStatementError as error:
        require_fixture(error.exit_code == 3 and error.sqlstate == "23505")
        require_fixture(error.durable_outcome == "FAILED_OR_MATCHING_PRIOR_OUTCOME_RETAINED")
    else:
        raise AssertionError("duplicate decision statement did not fail")
    retained_failure = review(2, corrected, "review-first", "review-constraint-failure", "review-failed-fresh-retry")
    require_fixture(retained_failure["status"] == "failed" and retained_failure["retry"] is True)
    observed_failure = store._execute(store._data({}) + _GUARD + b"""
SELECT concat((SELECT current_review_revision FROM zeoerp_item_heads WHERE item_id='reviewed-item-a'),':',
              (SELECT count(*) FROM zeoerp_review_versions WHERE item_id='reviewed-item-a'),':',
              (SELECT count(*) FROM zeoerp_effect_outcomes WHERE nonce='review-failed-nonce' AND outcome='failed'));
""", timeout=remaining_budget()).decode().strip()
    require_fixture(observed_failure == "2:2:1")
    return {"scope": "REAL_PG_REVIEW_CAS_HISTORY_ONLY_NOT_A1_A8", "retained": observed,
            "real_statement_failure_retained": observed_failure,
            "cases": ["authorized_initial_review", "concurrent_expected_version_one_winner",
                      "stale_refusal_audit", "retained_correction_reason_and_previous_revision"]}


def run_catalogue_cases(store, *, catalogue_schema, authority_factory, remaining_budget):
    """Continue real review fixture; verified and duplicate states stay separate."""
    from zeoerp.catalogue import CatalogueRecord, CatalogueState, DuplicateState
    from zeoerp.documents import ItemRef
    store = store.apply_catalogue_schema(catalogue_schema, timeout=remaining_budget())
    company = store._target.company_id

    def catalogue(expected, decision, nonce, duplicate=DuplicateState.DISTINCT_ITEM, rendezvous=None,
                  review_revision=2):
        record = CatalogueRecord(ItemRef(company, "reviewed-item-a", review_revision), decision,
            "proposed-attribution-not-authority", "proposed-reference-not-authority",
            CatalogueState.VERIFIED, duplicate, "synthetic independent catalogue review")
        payload = {"item_id": record.item.item_id, "review_revision": record.item.revision,
            "decision_id": decision, "state": record.state.value,
            "duplicate_state": duplicate.value, "reason": record.reason}
        req = BusinessRequest(company, "catalogue.record", record.item.item_id, expected,
                              "key-"+decision, canonical_json(payload))
        adapter, context = authority_factory(store, req, nonce, rendezvous)
        return store.record_catalogue(req, raw_context=context, authority=adapter,
                                      disposition=record, timeout=remaining_budget())

    suspected = catalogue(0, "catalogue-suspected", "catalogue-nonce-suspected", DuplicateState.SUSPECTED)
    require_fixture(suspected["status"] == "refused" and suspected["reason"] == "catalogue_verification_unresolved")
    initial = catalogue(0, "catalogue-initial", "catalogue-nonce-initial")
    require_fixture(initial["status"] == "committed" and initial["result"]["catalogue_revision"] == 1)
    old_review = catalogue(0, "catalogue-old-review", "catalogue-nonce-old", review_revision=1)
    require_fixture(old_review["status"] == "refused" and old_review["reason"] == "catalogue_review_not_current")
    rendezvous = Barrier(2, timeout=min(20, remaining_budget()))
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(catalogue, 1, "catalogue-race-"+str(n), "catalogue-race-nonce-"+str(n),
                               DuplicateState.DISTINCT_ITEM, rendezvous) for n in (1, 2)]
        replies = [future.result(timeout=remaining_budget()) for future in futures]
    require_fixture(sorted(value["status"] for value in replies) == ["committed", "refused"])
    require_fixture(next(value for value in replies if value["status"] == "refused")["reason"] == "stale_catalogue_version")
    observed = store._execute(store._data({}) + _GUARD + b"""
SELECT concat((SELECT current_revision FROM zeoerp_catalogue_heads WHERE item_id='reviewed-item-a'),':',
              (SELECT count(*) FROM zeoerp_catalogue_decisions WHERE item_id='reviewed-item-a'),':',
              (SELECT count(DISTINCT review_revision) FROM zeoerp_catalogue_decisions WHERE item_id='reviewed-item-a'));
""", timeout=remaining_budget()).decode().strip()
    require_fixture(observed == "2:2:1")
    return {"scope": "REAL_PG_CATALOGUE_VERSION_CASES_ONLY_NOT_A1_A8", "retained": observed,
            "cases": ["suspected_duplicate_cannot_verify", "exact_review_verified",
                      "old_review_refused", "concurrent_catalogue_one_winner"]}


def run_resolution_cases(store, *, authority_factory, remaining_budget):
    """Actual PG resolution state machine over a synthetic audit-only hold.

    This intentionally seeded hold is not an actual interrupted transport/A6
    demonstration. The controller must separately admit resolution approvers and
    substantively check the requested fixture disposition/evidence in policy.
    """
    from zeoerp.persistence import _BUSINESS_HOLD, _copy_payload
    company = store._target.company_id
    target = BusinessRequest(company, "document.submit", "uncertain-fixture-document", 0,
                             "uncertain-fixture-key", canonical_json({"fixture": "audit-only-hold"}))
    adapter, context = authority_factory(store, target, "uncertain-fixture-nonce", None)
    attempt = adapter.authorize(target, context)
    operation_id = sha256_bytes(canonical_json({"company_id": company, "caller_id": attempt.caller_id,
        "operation": attempt.operation, "idempotency_key": attempt.idempotency_key}))
    data = store._attempt_data(attempt, {})
    metadata = _copy_payload({"outcome": "ambiguous", "reason_ref": "explicitly_seeded_synthetic_hold"}, hold=True)
    store._execute(data + _GUARD + metadata + _BUSINESS_HOLD, timeout=remaining_budget())

    def resolve(expected, disposition, suffix):
        payload = {"target_issuer": attempt.issuer, "target_nonce": attempt.nonce,
            "target_operation_id": operation_id, "target_request_digest": attempt.request_digest,
            "disposition": disposition,
            "reason": "independently inspected synthetic audit-only hold",
            "evidence_ref": "controller-fixture-no-business-effect"}
        req = BusinessRequest(company, "effect.resolve", operation_id, expected,
                              "resolution-"+suffix, canonical_json(payload))
        auth, raw = authority_factory(store, req, "resolution-nonce-"+suffix, None)
        return store.resolve_effect(req, raw_context=raw, authority=auth,
            issuer=attempt.issuer, nonce=attempt.nonce, target_request_digest=attempt.request_digest,
            disposition=disposition,
            reason=payload["reason"], evidence_ref=payload["evidence_ref"], timeout=remaining_budget())

    first = resolve(0, "still_ambiguous", "initial")
    require_fixture(first["status"] == "committed")
    stale = resolve(0, "still_ambiguous", "stale")
    require_fixture(stale["status"] == "refused" and stale["reason"] == "stale_resolution_version")
    false_commit = resolve(1, "resolved_committed", "no-retained-result")
    require_fixture(false_commit["status"] == "refused")
    require_fixture(false_commit["reason"] == "committed_resolution_requires_retained_business_result")
    terminal = resolve(1, "resolved_failed", "failed")
    require_fixture(terminal["status"] == "committed")
    again = resolve(2, "still_ambiguous", "after-terminal")
    require_fixture(again["status"] == "refused" and again["reason"] == "resolution_chain_already_terminal")
    observed = store._execute(store._data({}) + _GUARD + b"""
SELECT concat((SELECT count(*) FROM zeoerp_effect_resolutions WHERE nonce='uncertain-fixture-nonce'),':',
              (SELECT outcome FROM zeoerp_effect_outcomes WHERE nonce='uncertain-fixture-nonce'),':',
              (SELECT count(*) FROM zeoerp_effect_claims WHERE nonce='uncertain-fixture-nonce'));
""", timeout=remaining_budget()).decode().strip()
    require_fixture(observed == "2:ambiguous:1")
    return {"scope": "REAL_PG_SEEDED_HOLD_RESOLUTION_ONLY_NOT_INTERRUPTION_A6",
        "retained": observed, "cases": ["versioned_append", "stale_refusal",
        "no_fabricated_commit_result", "terminal_chain_refusal", "original_claim_outcome_preserved"]}


def run_snapshot_case(store, *, snapshot_schema, originals, authority_factory,
                      artifact_sha256, remaining_budget):
    """Continue fixture to actual retained inventory + private candidate.

    Does not publish a trusted receipt, restart PG, back up, restore, or assert
    A4/A5/A6. Extra independently submitted documents are explicitly reviewed and
    reasoned-excluded, never silently omitted to manufacture a positive package.
    """
    from datetime import date
    from zeoerp.bundles import assemble_candidate, inventory_from_retained_bytes
    from zeoerp.catalogue import CatalogueRecord, CatalogueState, DuplicateState
    from zeoerp.documents import ItemRef, OriginalRef, ReviewedFields, DocumentKind
    from zeoerp.review import ReviewRecord, EvidenceLink, EvidenceRole
    from zeoerp.persistence import _review_payload
    store = store.apply_snapshot_schema(snapshot_schema, timeout=remaining_budget())
    company = store._target.company_id
    original_bytes = b"%PDF-1.4\nSynthetic ERP receipt, not customer or tax evidence.\n"
    digest = sha256_bytes(original_bytes)
    for document in ("receipt-b", "receipt-race"):
        original = OriginalRef(company, document, 1, "sha256-v1-"+digest, digest, len(original_bytes))
        record = ReviewRecord(ItemRef(company, "excluded-"+document, 1),
            ReviewedFields(DocumentKind.UNSUPPORTED, None, None),
            (EvidenceLink(original, EvidenceRole.PRIMARY),), "exclude-review-"+document,
            "preflight", "preflight", "synthetic controls explicitly excluded from accountant period")
        req = BusinessRequest(company, "review.record", record.item.item_id, 0,
            "exclude-review-key-"+document, canonical_json(_review_payload(record)))
        auth, raw = authority_factory(store, req, "exclude-review-nonce-"+document, None)
        result = store.record_review(req, raw_context=raw, authority=auth, originals=originals,
            fields=record.fields, evidence=record.evidence, decision_id=record.decision_id,
            reason=record.reason, timeout=remaining_budget())
        require_fixture(result["status"] == "committed")
        catalogue = CatalogueRecord(record.item, "exclude-catalogue-"+document, "preflight", "preflight",
            CatalogueState.EXCLUDED, DuplicateState.NOT_ASSESSED, record.reason)
        payload = {"item_id": record.item.item_id, "review_revision": 1,
            "decision_id": catalogue.decision_id, "state": catalogue.state.value,
            "duplicate_state": catalogue.duplicate_state.value, "reason": catalogue.reason}
        req = BusinessRequest(company, "catalogue.record", record.item.item_id, 0,
            "exclude-catalogue-key-"+document, canonical_json(payload))
        auth, raw = authority_factory(store, req, "exclude-catalogue-nonce-"+document, None)
        result = store.record_catalogue(req, raw_context=raw, authority=auth,
                                       disposition=catalogue, timeout=remaining_budget())
        require_fixture(result["status"] == "committed")

    identity = canonical_json({"company_id": company, "name": "Synthetic ERP fixture company"})
    payload = {"snapshot_id": "accountant-fixture-snapshot", "company_identity_sha256": sha256_bytes(identity),
        "period_start": "2026-10-01", "period_end_exclusive": "2026-11-01", "timezone": "UTC",
        "selection_rule": "issue_date_half_open", "product_version": "synthetic-fixture-v1",
        "artifact_sha256": artifact_sha256}
    req = BusinessRequest(company, "bundle.freeze", payload["snapshot_id"], 0,
                          "freeze-fixture-key", canonical_json(payload))
    auth, raw = authority_factory(store, req, "freeze-fixture-nonce", None)
    frozen = store.freeze_inventory(req, raw_context=raw, authority=auth, company_identity_json=identity,
        period_start=date(2026, 10, 1), period_end=date(2026, 11, 1), product_version=payload["product_version"],
        artifact_sha256=artifact_sha256, timeout=remaining_budget())
    require_fixture(frozen["status"] == "committed")
    retained_sha = frozen["result"]["inventory_sha256"]

    def read(nonce, key):
        req = BusinessRequest(company, "bundle.read", payload["snapshot_id"], 1,
                              key, canonical_json({"inventory_sha256": retained_sha}))
        auth, raw = authority_factory(store, req, nonce, None)
        result = store.read_frozen_inventory(req, raw_context=raw, authority=auth,
                                            inventory_sha256=retained_sha, timeout=remaining_budget())
        require_fixture(result["status"] == "committed")
        record = canonical_json(result["result"])
        require_fixture(sha256_bytes(record) == retained_sha)
        return record
    retained = read("read-fixture-nonce", "read-fixture-key")
    inventory = inventory_from_retained_bytes(retained, retained_sha)
    candidate = assemble_candidate(inventory, originals)
    require_fixture(candidate.ready_for_independent_verification and not candidate.unresolved)
    require_fixture(len(load_inventory(candidate.inventory_bytes)["included"]) == 1)
    again = assemble_candidate(inventory_from_retained_bytes(
        read("read-fixture-fresh-nonce", "read-fixture-fresh-key"), retained_sha), originals)
    require_fixture(candidate.manifest_bytes == again.manifest_bytes and candidate.inventory_bytes == again.inventory_bytes)
    return {"scope": "REAL_PG_FROZEN_INVENTORY_PRIVATE_CANDIDATE_NOT_PUBLICATION_RESTART_A4_A6",
        "snapshot_inventory_sha256": retained_sha, "manifest_sha256": candidate.manifest_sha256,
        "candidate_sha256": candidate.package_sha256, "candidate_bytes": len(candidate.package_bytes),
        "private_retained_inventory": retained, "private_candidate": candidate}  # Caller must NOT print binary/authority; approved artifact custody only.


def load_inventory(raw):
    from zeoerp.serialization import load_canonical_json
    return load_canonical_json(raw)


def run_resolution_digest_cases(store, *, authority_factory, remaining_budget):
    """Real PG regression for ERP-RESOLUTION-TARGET-DIGEST-01 over seeded holds.

    A is the preceding intake's real committed receipt-a/intake-a. B has a fresh
    authority but changed bytes under the SAME business key. Seeding an audit
    hold exercises reconciliation without pretending to inject a lost transport.
    """
    from zeoerp.persistence import _BUSINESS_HOLD, _copy_payload
    company = store._target.company_id
    raw_a = b"%PDF-1.4\nSynthetic ERP receipt, not customer or tax evidence.\n"
    raw_b = raw_a+b"changed request B, no accepted business effect\n"
    def seed(raw, nonce):
        request = BusinessRequest(company, "document.submit", "receipt-a", 0, "intake-a",
            canonical_json({"document_id": "receipt-a", "version": 1, "sha256": sha256_bytes(raw),
                "byte_count": len(raw), "provenance_ref": "independent-synthetic-fixture-v1"}))
        adapter, context = authority_factory(store, request, nonce, None)
        attempt = adapter.authorize(request, context)
        operation = sha256_bytes(canonical_json({"company_id": company, "caller_id": attempt.caller_id,
            "operation": attempt.operation, "idempotency_key": attempt.idempotency_key}))
        metadata = _copy_payload({"outcome": "ambiguous", "reason_ref": "seeded-digest-regression-only"}, hold=True)
        store._execute(store._attempt_data(attempt, {})+_GUARD+metadata+_BUSINESS_HOLD,
                       timeout=remaining_budget())
        return attempt, operation
    attempt_b, operation = seed(raw_b, "changed-B-ambiguous-nonce")
    attempt_a, same_operation = seed(raw_a, "matching-A-ambiguous-nonce")
    require_fixture(operation == same_operation and attempt_a.request_digest != attempt_b.request_digest)

    def resolve(target, disposition, suffix):
        payload = {"target_issuer": target.issuer, "target_nonce": target.nonce,
            "target_operation_id": operation, "target_request_digest": target.request_digest,
            "disposition": disposition, "reason": "independently checked exact digest regression fixture",
            "evidence_ref": "controller-known-A-commit-B-no-effect"}
        request = BusinessRequest(company, "effect.resolve", operation, 0,
                                  "digest-resolution-"+suffix, canonical_json(payload))
        adapter, context = authority_factory(store, request, "digest-resolution-nonce-"+suffix, None)
        return store.resolve_effect(request, raw_context=context, authority=adapter,
            issuer=target.issuer, nonce=target.nonce, target_request_digest=target.request_digest,
            disposition=disposition, reason=payload["reason"], evidence_ref=payload["evidence_ref"],
            timeout=remaining_budget())
    false_commit = resolve(attempt_b, "resolved_committed", "B-false-commit")
    require_fixture(false_commit["status"] == "refused")
    require_fixture(false_commit["reason"] == "committed_resolution_requires_retained_business_result")
    no_effect = resolve(attempt_b, "resolved_failed", "B-failed")
    require_fixture(no_effect["status"] == "committed" and no_effect["result"]["target_request_digest"] == attempt_b.request_digest)
    matching = resolve(attempt_a, "resolved_committed", "A-matching-commit")
    require_fixture(matching["status"] == "committed" and matching["result"]["target_request_digest"] == attempt_a.request_digest)
    # Inspect actual data, not only operation return labels. A's original and
    # immutable business result survive; no B original was accepted.
    raw = store._execute(store._data({"expected_a": sha256_bytes(raw_a), "forbidden_b": sha256_bytes(raw_b)})+_GUARD+b"""
SELECT concat((SELECT count(*) FROM zeoerp_original_versions o,zeoerp_input input
               WHERE o.document_id='receipt-a' AND o.stored_sha256=input.value::jsonb->>'expected_a'),':',
              (SELECT count(*) FROM zeoerp_original_versions o,zeoerp_input input
               WHERE o.stored_sha256=input.value::jsonb->>'forbidden_b'),':',
              (SELECT disposition FROM zeoerp_effect_resolutions WHERE nonce='changed-B-ambiguous-nonce'),':',
              (SELECT disposition FROM zeoerp_effect_resolutions WHERE nonce='matching-A-ambiguous-nonce'));
""", timeout=remaining_budget()).decode().strip()
    require_fixture(raw == "1:0:resolved_failed:resolved_committed")
    return {"scope": "REAL_PG_EXACT_DIGEST_RESOLUTION_REGRESSION_NOT_TRANSPORT_A6", "retained": raw}
