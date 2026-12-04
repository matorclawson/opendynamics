"""Fixed PostgreSQL17 transport for the admitted synthetic-controller slice.

Bindings/tool pins come from the independently admitted controller, never
request fields. The composed intake operation invokes the injected verifier and
claims its nonce in the same transaction as the metadata effect. That source is
UNQUALIFIED until actual PostgreSQL/authority review; no A1–A8 claim is implied.
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
import hashlib
import json
from pathlib import Path
import re
import subprocess
from types import MappingProxyType
from typing import NoReturn

from .authorization import AuthorizationAdapter, AuthorizedAttempt, BusinessRequest
from .documents import ItemRef, OriginalRef, ReviewedFields, require_id
from .media import BlobRef, BlobStore
from .serialization import load_canonical_json, sha256_bytes
from .review import EvidenceLink, ReviewRecord
from .catalogue import CatalogueRecord
from .bundles import PublicationProposal
from .serialization import canonical_json, require_sha256


class PersistenceError(RuntimeError):
    """A statement, binding, tool or schema check failed; raw SQL data is omitted."""


class TransactionOutcomeUnknown(PersistenceError):
    """The caller must hold this attempt for reconciliation, never replay blindly."""


class PsqlStatementError(PersistenceError):
    durable_outcome: str

    def __init__(self, exit_code: int, stderr_sha256: str, sqlstate: str | None):
        self.exit_code, self.stderr_sha256, self.sqlstate = exit_code, stderr_sha256, sqlstate
        super().__init__(f"psql transaction refused: exit={exit_code}, sqlstate={sqlstate}, stderr_sha256={stderr_sha256}")


@dataclass(frozen=True)
class ControllerDatabase:
    """Server-owned synthetic target data, NOT proof of caller authorization."""
    company_id: str
    socket_directory: str
    port: int
    database: str
    role: str
    private_home: str

    def __post_init__(self) -> None:
        require_id(self.company_id)
        if type(self.port) is not int or not 55000 < self.port <= 65535:
            raise PersistenceError("disposable company port must be above 55000")
        for value in (self.database, self.role):
            if type(value) is not str or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", value):
                raise PersistenceError("database and role require controller-owned identifiers")
        for value in (self.socket_directory, self.private_home):
            if type(value) is not str or not Path(value).is_absolute() or "\x00" in value:
                raise PersistenceError("controller paths must be absolute and explicit")


@dataclass(frozen=True)
class PsqlTool:
    """Resolved already-approved installed executable and externally supplied pin."""
    path: str
    sha256: str

    def __post_init__(self) -> None:
        if type(self.path) is not str or not Path(self.path).is_absolute() or "\x00" in self.path:
            raise PersistenceError("psql tool must be an explicit resolved installed path")
        if type(self.sha256) is not str or not re.fullmatch(r"[0-9a-f]{64}", self.sha256):
            raise PersistenceError("psql tool content pin is required")


def _copy_payload(payload: dict, *, hold: bool = False) -> bytes:
    """One JSON value as PostgreSQL TEXT COPY data, never SQL interpolation.

    Canonical JSON escapes control newlines; TEXT COPY additionally requires
    escaping its backslashes. A literal COPY terminator in a value stays data.
    """
    encoded = canonical_json(payload)
    table = b"zeoerp_hold" if hold is True else b"zeoerp_input"
    return (b"CREATE TEMP TABLE " + table + b" (value text NOT NULL) ON COMMIT DROP;\n"
            b"COPY " + table + b" (value) FROM STDIN;\n" +
            encoded[:-1].replace(b"\\", b"\\\\") + b"\n\\.\n")


# Filled from this exact authored migration, not an untrusted receipt field.
SCHEMA_VERSION = 1
SCHEMA_SHA256 = "4e03cea9aad12d5d28676994c3d6901cef0e95b67b7537f3ba6a8b19bc1aa0ac"
WORKFLOW_SCHEMA_SHA256 = "0589378110372cb5f81f79dd0adfb6c23c996a66939d2c49e14071ea881a8ea3"
CATALOGUE_SCHEMA_SHA256 = "f39c07c950654defd487afb0a6ccd167de6a94bff269f4821f1c4e90c0065fb0"
SNAPSHOT_SCHEMA_SHA256 = "5af4ab8145d2bfe8283b8a442e873c6fcff819c31f06e4386124c26e4a84652a"
PUBLICATION_SCHEMA_SHA256 = "0d06e3a7099d717ac1aa53f01ae05a0252403f3b220342d350f48cc60435dbd7"
SCHEMA_PINS = MappingProxyType({1: SCHEMA_SHA256, 2: WORKFLOW_SCHEMA_SHA256,
                              3: CATALOGUE_SCHEMA_SHA256, 4: SNAPSHOT_SCHEMA_SHA256, 5: PUBLICATION_SCHEMA_SHA256})

_CONNECTION_GUARD = b"""
SET LOCAL search_path = pg_catalog, public;
SET LOCAL client_encoding = 'UTF8';
DO $$ BEGIN
    IF current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999
       OR current_setting('server_encoding') <> 'UTF8' THEN
        RAISE EXCEPTION 'PostgreSQL17 UTF8 company database required';
    END IF;
END $$;
"""

_GUARD = b"""
DO $$ DECLARE expected jsonb; actual_company text; actual_hash text; actual_version integer;
BEGIN
    SELECT value::jsonb INTO STRICT expected FROM zeoerp_input;
    SELECT company_id INTO STRICT actual_company FROM zeoerp_company WHERE singleton;
    SELECT version, source_sha256 INTO STRICT actual_version, actual_hash
        FROM zeoerp_schema_history ORDER BY version DESC LIMIT 1;
    IF actual_company IS DISTINCT FROM expected->>'company_id'
       OR actual_version <> COALESCE((expected->>'schema_version')::integer,1)
       OR actual_hash IS DISTINCT FROM expected->>'schema_sha256' THEN
        RAISE EXCEPTION 'wrong company or schema version';
    END IF;
END $$;
"""


class PsqlStore:
    """Trusted controller transport; not a public request/SQL endpoint.

    Low-level setup helpers require controller admission. submit_original is
    composed with the injected authority and original custody; it accepts no
    transferable AuthorizedAttempt or request-selected SQL/database path.
    """
    def __init__(self, target: ControllerDatabase, tool: PsqlTool, *,
                 nonce_lookup_budget: Callable[[], float] | None = None,
                 expected_schema_version: int = 1):
        if not isinstance(target, ControllerDatabase) or not isinstance(tool, PsqlTool):
            raise PersistenceError("explicit controller binding and installed tool pin required")
        if nonce_lookup_budget is not None and not callable(nonce_lookup_budget):
            raise PersistenceError("controller-derived lookup budget must be callable")
        if type(expected_schema_version) is not int or expected_schema_version not in SCHEMA_PINS:
            raise PersistenceError("explicit supported schema version required")
        self._schema_version = expected_schema_version
        self._target = target
        self._tool = tool
        self._nonce_lookup_budget = nonce_lookup_budget

    def _data(self, fields: dict) -> bytes:
        return _copy_payload({**fields, "company_id": self._target.company_id,
                              "schema_version": self._schema_version,
                              "schema_sha256": SCHEMA_PINS[self._schema_version]})

    def _execute(self, script: bytes, *, timeout: float) -> bytes:
        if type(timeout) not in (float, int) or not 0 < timeout <= 300:
            raise PersistenceError("a bounded positive controller-derived timeout is required")
        p = Path(self._tool.path)
        if p.is_symlink() or not p.is_file():
            raise PersistenceError("resolved installed psql executable is unavailable")
        try:
            require_sha256(p.read_bytes(), self._tool.sha256)
        except ValueError as error:
            raise PersistenceError("installed psql content changed") from error
        home = Path(self._target.private_home)
        if not home.is_dir() or home.is_symlink():
            raise PersistenceError("controller-owned empty home is required")
        if any((home / name).exists() for name in (".pgpass", ".pg_service.conf", ".psqlrc")):
            raise PersistenceError("synthetic transport refuses credential/config files")
        env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "LC_ALL": "C",
               "PGPASSFILE": "/dev/null", "PGSERVICEFILE": "/dev/null"}
        args = [self._tool.path, "-X", "--set=ON_ERROR_STOP=1", "--single-transaction",
                "--no-password", "--set=VERBOSITY=sqlstate", "--quiet", "--no-align", "--tuples-only",
                "--host=" + self._target.socket_directory, "--port=" + str(self._target.port),
                "--dbname=" + self._target.database, "--username=" + self._target.role, "--file=-"]
        try:
            result = subprocess.run(args, input=_CONNECTION_GUARD + script, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, env=env, timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise TransactionOutcomeUnknown("psql did not return a conclusive transaction result") from error
        if result.returncode != 0:
            # Neither sensitive statement values nor raw stderr are propagated.
            digest = hashlib.sha256(result.stderr).hexdigest()
            match = re.search(rb"(?:ERROR|FATAL|PANIC):\s+([A-Z0-9]{5})(?:\s|$)", result.stderr)
            state = match.group(1).decode("ascii") if match else None
            if result.returncode != 3:
                # A connection/client failure can lose a COMMIT response.
                # Exit alone does not prove the business transaction rolled back.
                raise TransactionOutcomeUnknown(
                    f"psql transport result unknown: exit={result.returncode}, stderr_sha256={digest}")
            raise PsqlStatementError(result.returncode, digest, state)
        return result.stdout

    def initialize_company(self, *, migration_bytes: bytes | None = None, timeout: float) -> None:
        """ONE new empty synthetic database; repeats/drift refuse, never overwrite.

        Not migration authorization. The independent controller must have already
        admitted this precise target, schema pin and action. No role/cluster is
        created, restored, stopped or deleted by this method.
        """
        if self._schema_version != 1:
            raise PersistenceError("initialize only through the initial schema binding")
        if type(migration_bytes) is not bytes:
            raise PersistenceError("controller must supply the pinned migration resource")
        try:
            require_sha256(migration_bytes, SCHEMA_SHA256)
        except ValueError:
            raise PersistenceError("migration resource digest mismatch") from None
        script = migration_bytes
        data = self._data({})
        suffix = b"""
INSERT INTO zeoerp_company (company_id) SELECT value::jsonb->>'company_id' FROM zeoerp_input;
INSERT INTO zeoerp_schema_history (version, source_sha256)
    SELECT 1, value::jsonb->>'schema_sha256' FROM zeoerp_input;
"""
        self._execute(script + b"\n" + data + suffix, timeout=timeout)

    def check_company_schema(self, *, timeout: float) -> None:
        """Refuse missing, wrong-company or drifted schema before later operations."""
        data = self._data({})
        self._execute(data + _GUARD, timeout=timeout)

    def append_original_metadata(self, original: OriginalRef, *, blob_version: str,
                                 provenance_ref: str, timeout: float) -> None:
        """Internal append only; NOT the authorized/idempotent intake operation.

        The original object must already exist under admitted custody. Database
        values alone neither prove its bytes nor permit disclosure or publication.
        """
        if not isinstance(original, OriginalRef) or original.company_id != self._target.company_id:
            raise PersistenceError("original does not belong to the bound company")
        require_id(blob_version)
        require_id(provenance_ref)
        data = self._data({"company_id": original.company_id,
                              "document_id": original.document_id, "version": original.version,
                              "blob_id": original.blob_id, "blob_version": blob_version,
                              "sha256": original.sha256, "byte_count": original.byte_count,
                              "provenance_ref": provenance_ref})
        sql = b"""
INSERT INTO zeoerp_original_versions
    (company_id, document_id, version, blob_id, blob_version, stored_sha256, byte_count, provenance_ref)
SELECT j->>'company_id', j->>'document_id', (j->>'version')::integer,
       j->>'blob_id', j->>'blob_version', j->>'sha256', (j->>'byte_count')::bigint, j->>'provenance_ref'
FROM (SELECT value::jsonb AS j FROM zeoerp_input) AS supplied;
"""
        self._execute(data + _GUARD + sql, timeout=timeout)

    def authorization_nonce_seen(self, *, company_id: str, issuer: str, nonce: str) -> bool:
        """Core replay lookup in this SAME company PG ledger; never consumes/reset.

        Only the admitted verifier may call this after signature/scope checks.
        Missing budget, wrong company, database failure or malformed output is
        unknown/refused, never interpreted as an unused nonce.
        """
        if company_id != self._target.company_id or self._nonce_lookup_budget is None:
            raise PersistenceError("same-company ledger and controller budget required")
        require_id(issuer)
        require_id(nonce)
        data = self._data({"company_id": company_id,
                              "issuer": issuer, "nonce": nonce})
        sql = b"""
SELECT json_build_object('seen', EXISTS (
    SELECT 1 FROM zeoerp_effect_claims AS claims, zeoerp_input AS input
    WHERE claims.company_id = input.value::jsonb->>'company_id'
      AND claims.admitted_issuer = input.value::jsonb->>'issuer'
      AND claims.nonce = input.value::jsonb->>'nonce'));
"""
        raw = self._execute(data + _GUARD + sql, timeout=self._nonce_lookup_budget())
        try:
            value = json.loads(raw.decode("utf-8")) if len(raw) <= 1024 else None
        except (ValueError, UnicodeError):
            raise PersistenceError("nonce lookup result is unavailable") from None
        if type(value) is not dict or set(value) != {"seen"} or type(value["seen"]) is not bool:
            raise PersistenceError("nonce lookup result is ambiguous")
        return value["seen"]

    def apply_workflow_schema(self, migration_bytes: bytes, *, timeout: float):
        """Explicit fixed v1->v2 forward application, not automatic request migration."""
        if self._schema_version != 1:
            raise PersistenceError("workflow schema applies only to the initial bound version")
        try:
            require_sha256(migration_bytes, WORKFLOW_SCHEMA_SHA256)
        except ValueError:
            raise PersistenceError("workflow migration resource digest mismatch") from None
        data = self._data({"next_schema_sha256": WORKFLOW_SCHEMA_SHA256})
        end = b"""
INSERT INTO zeoerp_schema_history (version,source_sha256)
    SELECT 2,value::jsonb->>'next_schema_sha256' FROM zeoerp_input;
"""
        self._execute(data + _GUARD + migration_bytes + end, timeout=timeout)
        return PsqlStore(self._target, self._tool, nonce_lookup_budget=self._nonce_lookup_budget,
                         expected_schema_version=2)

    def submit_original(self, request: BusinessRequest, *, raw_context: bytes,
                        authority: AuthorizationAdapter, originals: BlobStore,
                        original_bytes: bytes, provenance_ref: str, timeout: float) -> dict:
        """Authorize EVERY attempt, preserve bytes, then atomically claim/intake.

        This is a controller-composed operation, not a generic SQL interface.
        Fresh authority is required even to retrieve an earlier business result.
        A repeated hash may reuse byte storage, never an economic item identity.
        Metadata errors after byte custody may leave a retained orphan blob; it
        is not eligible for export and is never deleted as part of a retry.
        """
        if self._schema_version < 2:
            raise PersistenceError("explicit workflow migration required")
        if not isinstance(authority, AuthorizationAdapter) or not isinstance(originals, BlobStore):
            raise PersistenceError("admitted authority and original-byte capabilities required")
        if (not isinstance(request, BusinessRequest) or request.company_id != self._target.company_id
                or request.operation != "document.submit" or request.expected_version != 0):
            raise PersistenceError("same-company new-document operation required")
        if type(original_bytes) is not bytes or not original_bytes:
            raise PersistenceError("nonempty original bytes required")
        require_id(provenance_ref)
        digest = sha256_bytes(original_bytes)
        expected_payload = canonical_json({"document_id": request.resource_ref, "version": 1,
            "sha256": digest, "byte_count": len(original_bytes), "provenance_ref": provenance_ref})
        if request.payload_json != expected_payload:
            raise PersistenceError("intake payload must bind exact bytes, identity and provenance")
        attempt = authority.authorize(request, raw_context)
        if originals.company_id != request.company_id:
            raise PersistenceError("original namespace belongs to another company")
        # No byte write, existing-byte disclosure or database business action
        # before current authority. The server-owned namespace also checks company.
        blob = originals.put(original_bytes)
        if blob.company_id != request.company_id or blob.sha256 != digest:
            raise PersistenceError("original custody binding mismatch")
        originals.read(blob)  # Verify retained bytes, including the existing-object path.
        result = canonical_json({"company_id": request.company_id, "document_id": request.resource_ref,
                                 "document_version": 1, "blob_version": blob.version,
                                 "sha256": blob.sha256, "byte_count": blob.byte_count})
        data = self._attempt_data(attempt, {"document_id": request.resource_ref,
            "blob_id": blob.object_name, "blob_version": blob.version,
            "stored_sha256": digest, "byte_count": len(original_bytes),
            "provenance_ref": provenance_ref, "result_hex": result.hex()})
        try:
            raw = self._execute(data + _GUARD + _INTAKE_TRANSACTION, timeout=timeout)
            return self._business_reply(raw)
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def _attempt_data(self, attempt: AuthorizedAttempt, fields: dict) -> bytes:
        """Private transport helper; AuthorizedAttempt is NOT a public bearer token."""
        operation_id = sha256_bytes(canonical_json({"company_id": attempt.company_id,
            "caller_id": attempt.caller_id, "operation": attempt.operation,
            "idempotency_key": attempt.idempotency_key}))
        attempt_id = sha256_bytes(canonical_json({"company_id": attempt.company_id,
            "issuer": attempt.issuer, "nonce": attempt.nonce}))
        return self._data({**fields, "operation_id": operation_id, "attempt_id": attempt_id,
            "caller_id": attempt.caller_id, "action": attempt.operation,
            "target_ref": attempt.resource_ref, "idempotency_key": attempt.idempotency_key,
            "request_digest": attempt.request_digest, "issuer": attempt.issuer,
            "nonce": attempt.nonce, "authority_ref": attempt.authorization_ref,
            "expires_at": attempt.expires_at.isoformat(),
            "runtime_attempt_ref": attempt.runtime_attempt_ref,
            "runtime_binding_ref": attempt.runtime_binding_ref})

    def record_review(self, request: BusinessRequest, *, raw_context: bytes,
                      authority: AuthorizationAdapter, originals: BlobStore,
                      fields: ReviewedFields, evidence: tuple[EvidenceLink, ...],
                      decision_id: str, reason: str, timeout: float) -> dict:
        """Human/policy-authorized review with locked expected-version CAS.

        New review versions never inherit an earlier catalogue approval. Every
        evidence reference and original is checked; proposed fields are not
        treated as reviewed data merely because an extraction produced them.
        """
        if self._schema_version < 2:
            raise PersistenceError("explicit workflow migration required")
        if not isinstance(authority, AuthorizationAdapter) or not isinstance(originals, BlobStore):
            raise PersistenceError("admitted authority and original capabilities required")
        if (not isinstance(request, BusinessRequest) or request.company_id != self._target.company_id
                or request.operation != "review.record"):
            raise PersistenceError("same-company review operation required")
        if not isinstance(fields, ReviewedFields):
            raise PersistenceError("explicit reviewed fields required")
        item = ItemRef(request.company_id, request.resource_ref, request.expected_version + 1)
        previous = None if request.expected_version == 0 else ItemRef(
            request.company_id, request.resource_ref, request.expected_version)
        # Domain construction is a validation preflight only, not authority.
        record = ReviewRecord(item, fields, evidence, decision_id, "preflight", "preflight", reason, previous)
        payload = _review_payload(record)
        if request.payload_json != canonical_json(payload):
            raise PersistenceError("review payload does not bind exact fields/evidence/reason")
        attempt = authority.authorize(request, raw_context)
        if originals.company_id != request.company_id:
            raise PersistenceError("original namespace belongs to another company")
        record = ReviewRecord(item, fields, evidence, decision_id,
            attempt.approving_principal_id, attempt.authorization_ref, reason, previous)
        for link in record.evidence:
            originals.read(BlobRef(request.company_id, link.original.sha256, link.original.byte_count))
        result = canonical_json({"company_id": item.company_id, "item_id": item.item_id,
                                 "review_revision": item.revision, "decision_id": decision_id})
        data = self._attempt_data(attempt, {**payload, "expected_version": request.expected_version,
            "reviewer_ref": attempt.approving_principal_id, "result_hex": result.hex()})
        try:
            raw = self._execute(data + _GUARD + _REVIEW_TRANSACTION, timeout=timeout)
            return self._business_reply(raw)
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def apply_catalogue_schema(self, migration_bytes: bytes, *, timeout: float):
        """Explicit pinned 2->3 migration; never a business-request side effect."""
        if self._schema_version != 2:
            raise PersistenceError("catalogue migration requires exact schema two")
        require_sha256(migration_bytes, CATALOGUE_SCHEMA_SHA256)
        data = self._data({"next_schema_sha256": CATALOGUE_SCHEMA_SHA256})
        end = b"""
INSERT INTO zeoerp_schema_history (version,source_sha256)
    SELECT 3,value::jsonb->>'next_schema_sha256' FROM zeoerp_input;
"""
        self._execute(data + _GUARD + migration_bytes + end, timeout=timeout)
        return PsqlStore(self._target, self._tool, nonce_lookup_budget=self._nonce_lookup_budget,
                         expected_schema_version=3)

    def record_catalogue(self, request: BusinessRequest, *, raw_context: bytes,
                         authority: AuthorizationAdapter, disposition: CatalogueRecord,
                         timeout: float) -> dict:
        """Record an independent exact-review catalogue/duplicate disposition.

        No catalogue disposition posts accounts, associates bank evidence or
        establishes statutory completeness. Global snapshot eligibility remains
        a separate check even when this version is verified.
        """
        if self._schema_version < 3:
            raise PersistenceError("explicit catalogue migration required")
        if not isinstance(request, BusinessRequest) or not isinstance(disposition, CatalogueRecord):
            raise PersistenceError("exact catalogue request and record required")
        item = disposition.item
        if (request.company_id != self._target.company_id or item.company_id != request.company_id
                or request.operation != "catalogue.record" or request.resource_ref != item.item_id
                or not isinstance(authority, AuthorizationAdapter)):
            raise PersistenceError("same-company catalogue binding required")
        payload = {"item_id": item.item_id, "review_revision": item.revision,
            "decision_id": disposition.decision_id, "state": disposition.state.value,
            "duplicate_state": disposition.duplicate_state.value, "reason": disposition.reason}
        if request.payload_json != canonical_json(payload):
            raise PersistenceError("catalogue payload must bind exact review and disposition")
        attempt = authority.authorize(request, raw_context)
        # Attribution is taken from the admitted approver, not the proposed
        # CatalogueRecord's caller-supplied principal/authority labels.
        result = canonical_json({"company_id": item.company_id, "item_id": item.item_id,
            "review_revision": item.revision, "catalogue_revision": request.expected_version+1,
            "decision_id": disposition.decision_id})
        data = self._attempt_data(attempt, {**payload, "expected_version": request.expected_version,
            "reviewer_ref": attempt.approving_principal_id, "result_hex": result.hex()})
        try:
            return self._business_reply(self._execute(data + _GUARD + _CATALOGUE_TRANSACTION, timeout=timeout))
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def resolve_effect(self, request: BusinessRequest, *, raw_context: bytes,
                       authority: AuthorizationAdapter, issuer: str, nonce: str,
                       target_request_digest: str, disposition: str, reason: str,
                       evidence_ref: str, timeout: float) -> dict:
        """Fresh human/policy-authorized append-only reconciliation, never replay.

        The Root current-policy callback must substantively admit the exact
        evidence and disposition, not trust an evidence-reference string. This
        source supplies no approval issuer or automatic reconciliation policy.
        resolved_committed additionally requires a retained immutable committed
        business result; result bytes can never be supplied by this caller.
        """
        if self._schema_version < 2 or not isinstance(authority, AuthorizationAdapter):
            raise PersistenceError("workflow schema and admitted authority required")
        if (not isinstance(request, BusinessRequest) or request.company_id != self._target.company_id
                or request.operation != "effect.resolve"):
            raise PersistenceError("same-company dedicated reconciliation authority required")
        for value in (issuer, nonce, reason, evidence_ref):
            require_id(value)
        if type(target_request_digest) is not str or not re.fullmatch('[0-9a-f]{64}', target_request_digest):
            raise PersistenceError("exact original target request digest required")
        if disposition not in ("still_ambiguous", "resolved_failed", "resolved_committed"):
            raise PersistenceError("explicit reconciliation disposition required")
        payload = {"target_issuer": issuer, "target_nonce": nonce, "target_operation_id": request.resource_ref,
            "target_request_digest": target_request_digest, "disposition": disposition, "reason": reason, "evidence_ref": evidence_ref}
        if request.payload_json != canonical_json(payload):
            raise PersistenceError("resolution payload does not bind exact target/evidence")
        attempt = authority.authorize(request, raw_context)
        result = canonical_json({"company_id": request.company_id, "issuer": issuer, "nonce": nonce,
            "resolution_revision": request.expected_version+1, "disposition": disposition,
            "target_request_digest": target_request_digest, "evidence_ref": evidence_ref})
        data = self._attempt_data(attempt, {**payload, "expected_version": request.expected_version,
            "reviewer_ref": attempt.approving_principal_id, "result_hex": result.hex()})
        try:
            return self._business_reply(self._execute(data + _GUARD + _RESOLUTION_TRANSACTION, timeout=timeout))
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def apply_snapshot_schema(self, migration_bytes: bytes, *, timeout: float):
        """Explicit pinned 3->4 controller migration, never on a business request."""
        if self._schema_version != 3:
            raise PersistenceError("snapshot migration requires exact schema three")
        require_sha256(migration_bytes, SNAPSHOT_SCHEMA_SHA256)
        data = self._data({"next_schema_sha256": SNAPSHOT_SCHEMA_SHA256})
        end = b"""
INSERT INTO zeoerp_schema_history (version,source_sha256)
    SELECT 4,value::jsonb->>'next_schema_sha256' FROM zeoerp_input;
"""
        self._execute(data + _GUARD + migration_bytes + end, timeout=timeout)
        return PsqlStore(self._target, self._tool, nonce_lookup_budget=self._nonce_lookup_budget,
                         expected_schema_version=4)

    def freeze_inventory(self, request: BusinessRequest, *, raw_context: bytes,
                         authority: AuthorizationAdapter, company_identity_json: bytes,
                         period_start: date, period_end: date, product_version: str,
                         artifact_sha256: str, timeout: float) -> dict:
        """Capture ONE MVCC statement, then retain its exact canonical inventory.

        The host supplies company identity/artifact expectations from its protected
        map, never a DSN or path from request data. Concurrent corrections after
        capture do not alter immutable versions retained here. This operation
        freezes scope only; no original-byte disclosure, assembly or publication.
        """
        if self._schema_version < 4 or not isinstance(authority, AuthorizationAdapter):
            raise PersistenceError("snapshot schema and admitted authority required")
        if (not isinstance(request, BusinessRequest) or request.company_id != self._target.company_id
                or request.operation != "bundle.freeze" or request.expected_version != 0):
            raise PersistenceError("same-company new snapshot operation required")
        if type(period_start) is not date or type(period_end) is not date or period_start >= period_end:
            raise PersistenceError("explicit half-open date period required")
        identity = load_canonical_json(company_identity_json)
        if type(identity) is not dict or identity.get("company_id") != request.company_id:
            raise PersistenceError("protected company identity mismatch")
        require_id(product_version)
        if type(artifact_sha256) is not str or not re.fullmatch('[0-9a-f]{64}', artifact_sha256):
            raise PersistenceError("actual admitted product artifact digest required")
        payload = {"snapshot_id": request.resource_ref, "company_identity_sha256": sha256_bytes(company_identity_json),
            "period_start": period_start.isoformat(), "period_end_exclusive": period_end.isoformat(),
            "timezone": "UTC", "selection_rule": "issue_date_half_open",
            "product_version": product_version, "artifact_sha256": artifact_sha256}
        if request.payload_json != canonical_json(payload):
            raise PersistenceError("snapshot request does not bind exact admitted scope")
        attempt = authority.authorize(request, raw_context)
        data = self._data({**payload, "company_identity": identity})
        capture_attempt = self._attempt_data(attempt, {})
        try:
            known_raw = self._execute(capture_attempt + _GUARD + _FREEZE_KEY_EXISTS, timeout=timeout)
            known = json.loads(known_raw) if len(known_raw)<=1024 else None
            if type(known) is not dict or set(known)!={"exists"} or type(known["exists"]) is not bool:
                raise TransactionOutcomeUnknown("frozen business-key state unavailable")
            if known["exists"]:
                # The fixed transaction still claims fresh authority, validates
                # payload equality and audits the retry. It never enters the
                # new-effect branch. A growing current ledger cannot prevent
                # recovering an earlier immutable result by re-capture limits.
                return self._business_reply(self._execute(
                    capture_attempt + _GUARD + _FREEZE_TRANSACTION, timeout=timeout))
            captured = self._execute(data + _GUARD + _CAPTURE_INVENTORY, timeout=timeout)
        except PsqlStatementError as error:
            self._retain_failure(capture_attempt, error)
            raise
        except TransactionOutcomeUnknown:
            self._retain_unknown(capture_attempt)
        try:
            value = json.loads(captured) if len(captured) <= 1048576 else None
            if type(value) is not dict or value.get("company_id") != request.company_id:
                raise ValueError
            record = canonical_json(value)
        except (ValueError, TypeError, UnicodeError):
            raise PersistenceError("consistent snapshot capture unavailable") from None
        digest = sha256_bytes(record)
        result = canonical_json({"company_id": request.company_id, "snapshot_id": request.resource_ref,
                                 "snapshot_revision": 1, "inventory_sha256": digest})
        bound = self._attempt_data(attempt, {"snapshot_id": request.resource_ref,
            "record_hex": record.hex(), "record_sha256": digest, "result_hex": result.hex()})
        try:
            return self._business_reply(self._execute(bound + _GUARD + _FREEZE_TRANSACTION, timeout=timeout))
        except TransactionOutcomeUnknown:
            self._retain_unknown(bound)
        except PsqlStatementError as error:
            self._retain_failure(bound, error)
            raise

    def read_frozen_inventory(self, request: BusinessRequest, *, raw_context: bytes,
                              authority: AuthorizationAdapter, inventory_sha256: str,
                              timeout: float) -> dict:
        """Fresh authorized exact-version read; no caller-selected path or DSN."""
        if (self._schema_version < 4 or not isinstance(request, BusinessRequest)
                or not isinstance(authority, AuthorizationAdapter)
                or request.company_id != self._target.company_id
                or request.operation != "bundle.read" or request.expected_version != 1):
            raise PersistenceError("same-company exact frozen-inventory authority required")
        if type(inventory_sha256) is not str or not re.fullmatch('[0-9a-f]{64}', inventory_sha256):
            raise PersistenceError("independent expected retained inventory digest required")
        if request.payload_json != canonical_json({"inventory_sha256": inventory_sha256}):
            raise PersistenceError("read request must bind the retained inventory digest")
        attempt = authority.authorize(request, raw_context)
        data = self._attempt_data(attempt, {"snapshot_id": request.resource_ref,
                                           "inventory_sha256": inventory_sha256})
        try:
            raw = self._execute(data + _GUARD + _READ_SNAPSHOT_TRANSACTION, timeout=timeout)
            return self._business_reply(raw, expected_result_sha256=inventory_sha256)
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def apply_publication_schema(self, migration_bytes: bytes, *, timeout: float):
        """Explicit pinned 4->5 migration, never a request-triggered side effect."""
        if self._schema_version != 4:
            raise PersistenceError("publication migration requires exact schema four")
        require_sha256(migration_bytes, PUBLICATION_SCHEMA_SHA256)
        data = self._data({"next_schema_sha256": PUBLICATION_SCHEMA_SHA256})
        end = b"""
INSERT INTO zeoerp_schema_history (version,source_sha256)
    SELECT 5,value::jsonb->>'next_schema_sha256' FROM zeoerp_input;
"""
        self._execute(data + _GUARD + migration_bytes + end, timeout=timeout)
        return PsqlStore(self._target, self._tool, nonce_lookup_budget=self._nonce_lookup_budget,
                         expected_schema_version=5)

    def request_publication(self, request: BusinessRequest, *, raw_context: bytes,
                            authority: AuthorizationAdapter, proposal: PublicationProposal,
                            timeout: float) -> dict:
        """Durably queue a proposal, not a verified/published output or receipt.

        Every retry needs fresh authority. The immutable source snapshot and its
        stored-byte digest are checked in the same transaction as the claim.
        A later admitted independent publisher must verify the proposed bytes;
        this method has no filesystem writer or protected receipt authority.
        """
        if (self._schema_version < 5 or not isinstance(authority, AuthorizationAdapter)
                or not isinstance(request, BusinessRequest) or not isinstance(proposal, PublicationProposal)
                or request.company_id != self._target.company_id or proposal.company_id != request.company_id
                or request.operation != "bundle.publication.request" or request.expected_version != 0
                or request.resource_ref != proposal.publication_id):
            raise PersistenceError("same-company new publication proposal required")
        if request.payload_json != canonical_json(proposal.payload()):
            raise PersistenceError("publication request must bind exact proposal")
        attempt = authority.authorize(request, raw_context)
        record = canonical_json({**proposal.payload(), "company_id": request.company_id,
            "publication_revision": 1, "stage": "requested", "complete": False,
            "verification": "pending_independent_publisher", "principal_ref": attempt.caller_id,
            "authority_ref": attempt.authorization_ref})
        data = self._attempt_data(attempt, {**proposal.payload(), "request_hex": record.hex(),
                                           "request_sha256": sha256_bytes(record)})
        try:
            return self._business_reply(self._execute(data + _GUARD + _PUBLICATION_REQUEST_TRANSACTION,
                                                     timeout=timeout))
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def read_publication_request(self, request: BusinessRequest, *, raw_context: bytes,
                                 authority: AuthorizationAdapter, timeout: float) -> dict:
        """Fresh-authority metadata read; pending proposals never mean complete."""
        if (self._schema_version < 5 or not isinstance(authority, AuthorizationAdapter)
                or not isinstance(request, BusinessRequest) or request.company_id != self._target.company_id
                or request.operation != "bundle.publication.read" or request.expected_version != 1):
            raise PersistenceError("same-company publication request read required")
        if request.payload_json != canonical_json({"publication_revision": 1}):
            raise PersistenceError("exact publication request revision required")
        attempt = authority.authorize(request, raw_context)
        data = self._attempt_data(attempt, {"publication_id": request.resource_ref})
        try:
            return self._business_reply(self._execute(data + _GUARD + _PUBLICATION_READ_TRANSACTION,
                                                     timeout=timeout))
        except TransactionOutcomeUnknown:
            self._retain_unknown(data)
        except PsqlStatementError as error:
            self._retain_failure(data, error)
            raise

    def _retain_unknown(self, data: bytes) -> NoReturn:
        """Audit-only hold using remaining original E, never business replay."""
        held = False
        if self._nonce_lookup_budget is not None:
            try:
                metadata = _copy_payload({"outcome": "ambiguous",
                    "reason_ref": "transport_unknown_owner_reconciliation"}, hold=True)
                self._execute(data + _GUARD + metadata + _BUSINESS_HOLD,
                              timeout=self._nonce_lookup_budget())
                held = True
            except PersistenceError:
                pass
        raise TransactionOutcomeUnknown(
            "business result unknown; exact attempt requires owner reconciliation; "
            + ("ledger hold/known outcome retained" if held else
               "durable hold unavailable; Runtime must retain admission hold")) from None

    def _retain_failure(self, data: bytes, error: PsqlStatementError):
        """Record known failed transaction without repeating its business SQL.

        A concurrent used-nonce loser preserves the winner's matching outcome.
        If the ledger is unavailable, the controller must keep its admission
        hold; this function never reports that failure evidence was persisted.
        """
        error.durable_outcome = "UNAVAILABLE_OWNER_ADMISSION_HOLD_REQUIRED"
        if self._nonce_lookup_budget is None:
            return
        reason = "statement_failure:"+(error.sqlstate or "unknown")+":"+error.stderr_sha256
        metadata = _copy_payload({"outcome": "failed", "reason_ref": reason}, hold=True)
        try:
            self._execute(data + _GUARD + metadata + _BUSINESS_HOLD,
                          timeout=self._nonce_lookup_budget())
        except PersistenceError:
            return
        error.durable_outcome = "FAILED_OR_MATCHING_PRIOR_OUTCOME_RETAINED"

    @staticmethod
    def _business_reply(raw: bytes, *, expected_result_sha256: str | None = None) -> dict:
        try:
            value = json.loads(raw) if len(raw) <= 4*1048576 else None
            if (type(value) is not dict or set(value) != {"status", "reason", "retry", "result_hex"}
                    or value["status"] not in ("committed", "refused", "failed", "ambiguous")
                    or type(value["retry"]) is not bool or type(value["reason"]) is not str):
                raise ValueError
            encoded = value.pop("result_hex")
            stored = None if encoded is None else bytes.fromhex(encoded)
            if stored is not None and expected_result_sha256 is not None:
                require_sha256(stored, expected_result_sha256)  # hash ACTUAL bytes before parsing
            value["result"] = None if stored is None else load_canonical_json(stored)
            return value
        except (ValueError, TypeError, UnicodeError):
            raise TransactionOutcomeUnknown("business result unavailable; hold attempt for reconciliation") from None


# All identifiers/statements below are fixed source. Request data enters only
# via TEXT COPY. One --single-transaction invocation owns claim + business
# mutation + outcome + attempt audit; there is no read-check-write nonce cache.
_BUSINESS_PREFIX = b"""
CREATE TEMP TABLE zeoerp_reply (value jsonb NOT NULL) ON COMMIT DROP;
DO $$
DECLARE j jsonb; n integer; inserted integer; existing zeoerp_business_operations%ROWTYPE;
        prior zeoerp_business_results%ROWTYPE; state text; why text; output bytea; retried boolean := false;
BEGIN
    SELECT value::jsonb INTO STRICT j FROM zeoerp_input;
    INSERT INTO zeoerp_effect_claims
        (company_id,admitted_issuer,nonce,operation_id,authority_ref,operation_digest,
         expires_at,runtime_attempt_ref,runtime_binding_ref)
    VALUES (j->>'company_id',j->>'issuer',j->>'nonce',j->>'operation_id',
            j->>'authority_ref',j->>'request_digest',(j->>'expires_at')::timestamptz,
            j->>'runtime_attempt_ref',j->>'runtime_binding_ref')
    ON CONFLICT (company_id,admitted_issuer,nonce) DO NOTHING;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN
        -- A concurrent verifier may also have observed unused. This unique
        -- insertion is the deciding claim; the loser has NO business effect.
        RAISE EXCEPTION USING ERRCODE='Z2002', MESSAGE='effect nonce already claimed';
    END IF;
    INSERT INTO zeoerp_business_operations
        (company_id,operation_id,principal_ref,action,idempotency_key,payload_sha256)
    VALUES (j->>'company_id',j->>'operation_id',j->>'caller_id',j->>'action',
            j->>'idempotency_key',j->>'request_digest')
    ON CONFLICT (company_id,principal_ref,action,idempotency_key) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    SELECT * INTO STRICT existing FROM zeoerp_business_operations
        WHERE company_id=j->>'company_id' AND principal_ref=j->>'caller_id'
          AND action=j->>'action' AND idempotency_key=j->>'idempotency_key' FOR UPDATE;
    IF existing.operation_id <> j->>'operation_id' THEN
        RAISE EXCEPTION 'business namespace identity mismatch';
    END IF;
    IF existing.payload_sha256 <> j->>'request_digest' THEN
        state := 'refused'; why := 'business_payload_conflict';
    ELSIF inserted=0 THEN
        retried := true;
        SELECT * INTO prior FROM zeoerp_business_results
            WHERE company_id=existing.company_id AND operation_id=existing.operation_id;
        IF NOT FOUND THEN state := 'ambiguous'; why := 'business_result_missing_hold';
        ELSE state := prior.status; why := prior.reason_ref; output := prior.result_bytes; END IF;
    ELSE
"""
_INTAKE_EFFECT = b"""        INSERT INTO zeoerp_original_versions
                (company_id,document_id,version,blob_id,blob_version,stored_sha256,byte_count,provenance_ref)
            VALUES (j->>'company_id',j->>'document_id',1,j->>'blob_id',j->>'blob_version',
                    j->>'stored_sha256',(j->>'byte_count')::bigint,j->>'provenance_ref')
            ON CONFLICT (company_id,document_id,version) DO NOTHING;
        GET DIAGNOSTICS n = ROW_COUNT;
        IF n=0 THEN state := 'refused'; why := 'document_identity_already_exists';
        ELSE state := 'committed'; why := 'original_registered'; output := decode(j->>'result_hex','hex'); END IF;
"""
_BUSINESS_SUFFIX = b"""        INSERT INTO zeoerp_business_results
            (company_id,operation_id,status,result_bytes,result_sha256,reason_ref)
        VALUES (existing.company_id,existing.operation_id,state,output,
                CASE WHEN output IS NULL THEN NULL ELSE encode(sha256(output),'hex') END,why);
    END IF;
    INSERT INTO zeoerp_effect_outcomes
        (company_id,admitted_issuer,nonce,outcome,reason_ref,result_bytes,result_sha256)
    VALUES (j->>'company_id',j->>'issuer',j->>'nonce',state,why,output,
            CASE WHEN output IS NULL THEN NULL ELSE encode(sha256(output),'hex') END);
    IF j->>'action'='document.submit' THEN
    INSERT INTO zeoerp_submission_attempts
        (company_id,attempt_id,operation_id,principal_ref,payload_sha256,disposition,reason_ref)
    VALUES (j->>'company_id',j->>'attempt_id',existing.operation_id,j->>'caller_id',j->>'request_digest',
            CASE WHEN state<>'committed' THEN 'refused' WHEN retried THEN 'retry' ELSE 'submitted' END,why);
    END IF;
    INSERT INTO zeoerp_audit_attempts
        (company_id,attempt_id,principal_ref,action,target_ref,outcome,reason_ref)
    VALUES (j->>'company_id',j->>'attempt_id',j->>'caller_id',j->>'action',j->>'target_ref',state,why);
    INSERT INTO zeoerp_reply VALUES (jsonb_build_object('status',state,'reason',why,
        'retry',retried,'result_hex',CASE WHEN output IS NULL THEN NULL ELSE encode(output,'hex') END));
END $$;
-- Force deferred integrity/expiry failures BEFORE emitting any positive reply.
SET CONSTRAINTS ALL IMMEDIATE;
SELECT value FROM zeoerp_reply;
"""
_INTAKE_TRANSACTION = _BUSINESS_PREFIX + _INTAKE_EFFECT + _BUSINESS_SUFFIX

_BUSINESS_HOLD = b"""
-- A lost response is not proof of rollback. Claim uniqueness waits for a
-- still-running original; if it committed, preserve its known outcome. If it
-- rolled back, retain an ambiguous business slot and consumed nonce instead of
-- turning absence of a success row into permission to repeat the effect.
DO $$
DECLARE j jsonb; h jsonb; n integer; existing zeoerp_business_operations%ROWTYPE;
BEGIN
    SELECT value::jsonb INTO STRICT j FROM zeoerp_input;
    SELECT value::jsonb INTO STRICT h FROM zeoerp_hold;
    IF h->>'outcome' NOT IN ('ambiguous','failed') OR length(h->>'reason_ref') NOT BETWEEN 1 AND 256 THEN
        RAISE EXCEPTION 'invalid audit-only hold disposition';
    END IF;
    INSERT INTO zeoerp_effect_claims
        (company_id,admitted_issuer,nonce,operation_id,authority_ref,operation_digest,
         expires_at,runtime_attempt_ref,runtime_binding_ref)
    VALUES (j->>'company_id',j->>'issuer',j->>'nonce',j->>'operation_id',j->>'authority_ref',
            j->>'request_digest',(j->>'expires_at')::timestamptz,
            j->>'runtime_attempt_ref',j->>'runtime_binding_ref')
    ON CONFLICT (company_id,admitted_issuer,nonce) DO NOTHING;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n=0 THEN
        IF NOT EXISTS (SELECT 1 FROM zeoerp_effect_claims
            WHERE company_id=j->>'company_id' AND admitted_issuer=j->>'issuer'
              AND nonce=j->>'nonce' AND operation_id=j->>'operation_id'
              AND authority_ref=j->>'authority_ref' AND operation_digest=j->>'request_digest') THEN
            RAISE EXCEPTION 'unknown-attempt binding mismatch';
        END IF;
        RETURN;
    END IF;
    INSERT INTO zeoerp_business_operations
        (company_id,operation_id,principal_ref,action,idempotency_key,payload_sha256)
    VALUES (j->>'company_id',j->>'operation_id',j->>'caller_id',j->>'action',
            j->>'idempotency_key',j->>'request_digest')
    ON CONFLICT (company_id,principal_ref,action,idempotency_key) DO NOTHING;
    SELECT * INTO STRICT existing FROM zeoerp_business_operations
        WHERE company_id=j->>'company_id' AND principal_ref=j->>'caller_id'
          AND action=j->>'action' AND idempotency_key=j->>'idempotency_key' FOR UPDATE;
    IF existing.operation_id <> j->>'operation_id' THEN RAISE EXCEPTION 'business identity mismatch'; END IF;
    INSERT INTO zeoerp_business_results (company_id,operation_id,status,reason_ref)
    VALUES (existing.company_id,existing.operation_id,h->>'outcome',h->>'reason_ref')
    ON CONFLICT (company_id,operation_id) DO NOTHING;
    INSERT INTO zeoerp_effect_outcomes (company_id,admitted_issuer,nonce,outcome,reason_ref)
    VALUES (j->>'company_id',j->>'issuer',j->>'nonce',h->>'outcome',h->>'reason_ref');
    INSERT INTO zeoerp_audit_attempts
        (company_id,attempt_id,principal_ref,action,target_ref,outcome,reason_ref)
    VALUES (j->>'company_id',j->>'attempt_id',j->>'caller_id',j->>'action',j->>'target_ref',
            h->>'outcome',h->>'reason_ref');
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
"""


def _review_payload(record: ReviewRecord) -> dict:
    fields = record.fields
    money = next((v for v in (fields.gross, fields.net, fields.tax) if v is not None), None)
    return {"item_id": record.item.item_id, "revision": record.item.revision,
        "decision_id": record.decision_id, "reason": record.reason,
        "document_kind": fields.kind.value,
        "issue_date": None if fields.issue_date is None else fields.issue_date.isoformat(),
        "gross_minor": None if fields.gross is None else str(fields.gross.minor_units),
        "net_minor": None if fields.net is None else str(fields.net.minor_units),
        "tax_minor": None if fields.tax is None else str(fields.tax.minor_units),
        "currency": None if money is None else money.currency,
        "currency_scale": None if money is None else money.scale,
        "money_policy_version": None if money is None else money.policy_version,
        "credit_item_id": None if fields.credit_for is None else fields.credit_for.item_id,
        "credit_item_revision": None if fields.credit_for is None else fields.credit_for.revision,
        "evidence": [{"document_id": link.original.document_id,
                      "document_version": link.original.version, "role": link.role.value,
                      "blob_id": link.original.blob_id, "stored_sha256": link.original.sha256,
                      "byte_count": link.original.byte_count} for link in record.evidence]}


_REVIEW_EFFECT = b"""
        -- Serialize also the absent-head case; ordinary row locking alone
        -- cannot lock a resource which does not exist yet. Hash collisions
        -- only serialize unrelated items; they grant no authority.
        PERFORM pg_advisory_xact_lock(hashtextextended(j->>'item_id',0));
        SELECT current_review_revision INTO n FROM zeoerp_item_heads
            WHERE company_id=j->>'company_id' AND item_id=j->>'item_id' FOR UPDATE;
        IF NOT FOUND THEN n := 0; END IF;
        IF n <> (j->>'expected_version')::integer THEN
            state := 'refused'; why := 'stale_review_version';
        ELSIF EXISTS (
            SELECT 1 FROM jsonb_array_elements(j->'evidence') AS e
            WHERE NOT EXISTS (SELECT 1 FROM zeoerp_original_versions AS o
                WHERE o.company_id=j->>'company_id' AND o.document_id=e->>'document_id'
                  AND o.version=(e->>'document_version')::integer AND o.blob_id=e->>'blob_id'
                  AND o.stored_sha256=e->>'stored_sha256' AND o.byte_count=(e->>'byte_count')::bigint)) THEN
            state := 'refused'; why := 'evidence_version_mismatch';
        ELSE
            IF n=0 THEN
                INSERT INTO zeoerp_item_heads (company_id,item_id,current_review_revision)
                    VALUES (j->>'company_id',j->>'item_id',1);
            ELSE
                UPDATE zeoerp_item_heads SET current_review_revision=n+1
                    WHERE company_id=j->>'company_id' AND item_id=j->>'item_id';
            END IF;
            INSERT INTO zeoerp_review_versions
                (company_id,item_id,revision,previous_revision,decision_id,principal_ref,authority_ref,
                 reason,document_kind,issue_date,gross_minor,net_minor,tax_minor,currency,currency_scale,
                 money_policy_version,credit_item_id,credit_item_revision)
            VALUES (j->>'company_id',j->>'item_id',n+1,CASE WHEN n=0 THEN NULL ELSE n END,
                    j->>'decision_id',j->>'reviewer_ref',j->>'authority_ref',j->>'reason',
                    j->>'document_kind',(j->>'issue_date')::date,(j->>'gross_minor')::numeric,
                    (j->>'net_minor')::numeric,(j->>'tax_minor')::numeric,j->>'currency',
                    (j->>'currency_scale')::integer,j->>'money_policy_version',
                    j->>'credit_item_id',(j->>'credit_item_revision')::integer);
            INSERT INTO zeoerp_evidence_links
                (company_id,item_id,review_revision,document_id,document_version,role)
                SELECT j->>'company_id',j->>'item_id',n+1,e->>'document_id',
                       (e->>'document_version')::integer,e->>'role'
                FROM jsonb_array_elements(j->'evidence') AS e;
            state := 'committed'; why := 'review_recorded'; output := decode(j->>'result_hex','hex');
        END IF;
"""
_REVIEW_TRANSACTION = _BUSINESS_PREFIX + _REVIEW_EFFECT + _BUSINESS_SUFFIX

_CATALOGUE_EFFECT = b"""
        PERFORM pg_advisory_xact_lock(hashtextextended(j->>'item_id',0));
        SELECT current_review_revision INTO n FROM zeoerp_item_heads
            WHERE company_id=j->>'company_id' AND item_id=j->>'item_id' FOR UPDATE;
        IF NOT FOUND OR n<>(j->>'review_revision')::integer THEN
            state := 'refused'; why := 'catalogue_review_not_current';
        ELSE
            SELECT current_revision INTO n FROM zeoerp_catalogue_heads
                WHERE company_id=j->>'company_id' AND item_id=j->>'item_id'
                  AND review_revision=(j->>'review_revision')::integer FOR UPDATE;
            IF NOT FOUND THEN n := 0; END IF;
            IF n<>(j->>'expected_version')::integer THEN
                state := 'refused'; why := 'stale_catalogue_version';
            ELSIF j->>'state'='verified' AND (j->>'duplicate_state'<>'distinct_item' OR NOT EXISTS (
                SELECT 1 FROM zeoerp_review_versions r
                WHERE r.company_id=j->>'company_id' AND r.item_id=j->>'item_id'
                  AND r.revision=(j->>'review_revision')::integer
                  AND r.document_kind IN ('receipt','invoice','credit_note')
                  AND r.issue_date IS NOT NULL AND r.gross_minor IS NOT NULL
                  AND (r.document_kind<>'credit_note' OR EXISTS (
                      SELECT 1 FROM zeoerp_review_versions c
                      WHERE c.company_id=r.company_id AND c.item_id=r.credit_item_id
                        AND c.revision=r.credit_item_revision AND c.document_kind IN ('receipt','invoice')
                        AND c.gross_minor IS NOT NULL AND c.currency=r.currency
                        AND c.currency_scale=r.currency_scale AND c.money_policy_version=r.money_policy_version)))) THEN
                state := 'refused'; why := 'catalogue_verification_unresolved';
            ELSE
                INSERT INTO zeoerp_catalogue_decisions
                    (company_id,decision_id,item_id,review_revision,principal_ref,authority_ref,
                     state,duplicate_state,reason,revision)
                VALUES (j->>'company_id',j->>'decision_id',j->>'item_id',(j->>'review_revision')::integer,
                        j->>'reviewer_ref',j->>'authority_ref',j->>'state',j->>'duplicate_state',j->>'reason',n+1);
                IF n=0 THEN
                    INSERT INTO zeoerp_catalogue_heads
                        (company_id,item_id,review_revision,current_revision,decision_id)
                    VALUES (j->>'company_id',j->>'item_id',(j->>'review_revision')::integer,1,j->>'decision_id');
                ELSE
                    UPDATE zeoerp_catalogue_heads SET current_revision=n+1,decision_id=j->>'decision_id'
                        WHERE company_id=j->>'company_id' AND item_id=j->>'item_id'
                          AND review_revision=(j->>'review_revision')::integer;
                END IF;
                state := 'committed'; why := 'catalogue_disposition_recorded'; output := decode(j->>'result_hex','hex');
            END IF;
        END IF;
"""
_CATALOGUE_TRANSACTION = _BUSINESS_PREFIX + _CATALOGUE_EFFECT + _BUSINESS_SUFFIX

_RESOLUTION_EFFECT = b"""
        -- Target values are separate from the resolver's FRESH issuer/nonce.
        -- Lock the immutable target claim as the per-nonce resolution mutex.
        PERFORM 1 FROM zeoerp_effect_claims
            WHERE company_id=j->>'company_id' AND admitted_issuer=j->>'target_issuer'
              AND nonce=j->>'target_nonce' AND operation_id=j->>'target_operation_id'
              AND operation_digest=j->>'target_request_digest' FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM zeoerp_effect_outcomes
            WHERE company_id=j->>'company_id' AND admitted_issuer=j->>'target_issuer'
              AND nonce=j->>'target_nonce' AND outcome='ambiguous') THEN
            state := 'refused'; why := 'resolution_requires_ambiguous_target';
        ELSE
            SELECT revision,disposition INTO n,why FROM zeoerp_effect_resolutions
                WHERE company_id=j->>'company_id' AND admitted_issuer=j->>'target_issuer'
                  AND nonce=j->>'target_nonce' ORDER BY revision DESC LIMIT 1;
            IF NOT FOUND THEN n := 0; why := NULL; END IF;
            IF why IN ('resolved_committed','resolved_failed') THEN
                state := 'refused'; why := 'resolution_chain_already_terminal';
            ELSIF n<>(j->>'expected_version')::integer THEN
                state := 'refused'; why := 'stale_resolution_version';
            ELSIF j->>'disposition'='resolved_committed' AND NOT EXISTS (
                SELECT 1 FROM zeoerp_business_results z JOIN zeoerp_business_operations b
                  ON b.company_id=z.company_id AND b.operation_id=z.operation_id
                  JOIN zeoerp_effect_claims t ON t.company_id=b.company_id AND t.operation_id=b.operation_id
                  WHERE z.company_id=j->>'company_id' AND z.operation_id=j->>'target_operation_id'
                    AND t.admitted_issuer=j->>'target_issuer' AND t.nonce=j->>'target_nonce'
                    AND t.operation_digest=b.payload_sha256 AND t.operation_digest=j->>'target_request_digest'
                    AND z.status='committed' AND z.result_bytes IS NOT NULL
                    AND encode(sha256(z.result_bytes),'hex')=z.result_sha256) THEN
                state := 'refused'; why := 'committed_resolution_requires_retained_business_result';
            ELSIF j->>'disposition'='resolved_failed' AND EXISTS (
                SELECT 1 FROM zeoerp_business_results z JOIN zeoerp_business_operations b
                  ON b.company_id=z.company_id AND b.operation_id=z.operation_id
                  JOIN zeoerp_effect_claims t ON t.company_id=b.company_id AND t.operation_id=b.operation_id
                  WHERE z.company_id=j->>'company_id' AND z.operation_id=j->>'target_operation_id'
                    AND t.admitted_issuer=j->>'target_issuer' AND t.nonce=j->>'target_nonce'
                    AND t.operation_digest=b.payload_sha256 AND t.operation_digest=j->>'target_request_digest'
                    AND z.status='committed') THEN
                state := 'refused'; why := 'failed_resolution_conflicts_with_retained_commit';
            ELSE
                INSERT INTO zeoerp_effect_resolutions
                    (company_id,admitted_issuer,nonce,revision,previous_revision,disposition,
                     principal_ref,authority_ref,reason_ref)
                VALUES (j->>'company_id',j->>'target_issuer',j->>'target_nonce',n+1,
                        CASE WHEN n=0 THEN NULL ELSE n END,j->>'disposition',
                        j->>'reviewer_ref',j->>'authority_ref',(j->>'reason')||';evidence='||(j->>'evidence_ref'));
                state := 'committed'; why := 'effect_resolution_recorded'; output := decode(j->>'result_hex','hex');
            END IF;
        END IF;
"""
_RESOLUTION_TRANSACTION = _BUSINESS_PREFIX + _RESOLUTION_EFFECT + _BUSINESS_SUFFIX

_CAPTURE_INVENTORY = b"""
CREATE TEMP TABLE zeoerp_capture (record jsonb NOT NULL) ON COMMIT DROP;
-- ALL nested reads use this ONE statement's MVCC snapshot. No paged read or
-- later lookup replaces a version after it has been captured.
INSERT INTO zeoerp_capture
SELECT jsonb_build_object(
    'record_format','zeoerp-frozen-records/v1','company_id',j->>'company_id',
    'snapshot_id',j->>'snapshot_id','company_identity',j->'company_identity',
    'period_start',j->>'period_start','period_end_exclusive',j->>'period_end_exclusive',
    'timezone','UTC','selection_rule','issue_date_half_open',
    'product_version',j->>'product_version','artifact_sha256',j->>'artifact_sha256',
    'schema_version',(j->>'schema_version')::integer,'captured_pg_snapshot',pg_current_snapshot()::text,
    'originals',COALESCE((SELECT jsonb_agg(to_jsonb(o) || jsonb_build_object('byte_count',o.byte_count::text,
        'submissions',COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.attempt_id)
          FROM zeoerp_submission_attempts a JOIN zeoerp_business_operations b
            ON b.company_id=a.company_id AND b.operation_id=a.operation_id
          JOIN zeoerp_business_results z ON z.company_id=b.company_id AND z.operation_id=b.operation_id
          WHERE b.action='document.submit' AND z.status='committed' AND a.company_id=o.company_id
            AND convert_from(z.result_bytes,'UTF8')::jsonb->>'document_id'=o.document_id
            AND (convert_from(z.result_bytes,'UTF8')::jsonb->>'document_version')::integer=o.version),'[]'::jsonb))
          ORDER BY o.document_id,o.version) FROM zeoerp_original_versions o WHERE o.company_id=j->>'company_id'),'[]'::jsonb),
    'reviews',COALESCE((SELECT jsonb_agg((to_jsonb(r)-'creation_xid') || jsonb_build_object(
        'gross_minor',r.gross_minor::text,'net_minor',r.net_minor::text,'tax_minor',r.tax_minor::text,
        'evidence',COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.document_id,l.document_version)
          FROM zeoerp_evidence_links l WHERE l.company_id=r.company_id AND l.item_id=r.item_id
            AND l.review_revision=r.revision),'[]'::jsonb)) ORDER BY r.item_id,r.revision)
        FROM zeoerp_review_versions r JOIN zeoerp_item_heads h ON h.company_id=r.company_id
          AND h.item_id=r.item_id AND h.current_review_revision=r.revision
        WHERE r.company_id=j->>'company_id'),'[]'::jsonb),
    'catalogues',COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.item_id,c.review_revision,c.revision)
        FROM zeoerp_catalogue_decisions c JOIN zeoerp_catalogue_heads h ON h.company_id=c.company_id
          AND h.item_id=c.item_id AND h.review_revision=c.review_revision AND h.current_revision=c.revision
        JOIN zeoerp_item_heads i ON i.company_id=c.company_id AND i.item_id=c.item_id
          AND i.current_review_revision=c.review_revision WHERE c.company_id=j->>'company_id'),'[]'::jsonb))
FROM (SELECT value::jsonb j FROM zeoerp_input) supplied;
DO $$ BEGIN
    IF (SELECT octet_length(record::text) FROM zeoerp_capture)>1048576 THEN
        RAISE EXCEPTION USING ERRCODE='Z4001', MESSAGE='snapshot inventory exceeds explicit capture limit';
    END IF;
END $$;
SELECT record FROM zeoerp_capture;
"""
_FREEZE_EFFECT = b"""
        IF encode(sha256(decode(j->>'record_hex','hex')),'hex')<>j->>'record_sha256' THEN
            RAISE EXCEPTION 'canonical snapshot record digest mismatch';
        END IF;
        INSERT INTO zeoerp_export_snapshots
            (company_id,snapshot_id,revision,operation_id,record_bytes,record_sha256)
        VALUES (j->>'company_id',j->>'snapshot_id',1,j->>'operation_id',
                decode(j->>'record_hex','hex'),j->>'record_sha256')
        ON CONFLICT (company_id,snapshot_id,revision) DO NOTHING;
        GET DIAGNOSTICS n = ROW_COUNT;
        IF n=0 THEN state := 'refused'; why := 'snapshot_identity_already_frozen';
        ELSE
            INSERT INTO zeoerp_export_originals
                (company_id,snapshot_id,snapshot_revision,document_id,document_version)
            SELECT j->>'company_id',j->>'snapshot_id',1,o->>'document_id',(o->>'version')::integer
                FROM jsonb_array_elements(convert_from(decode(j->>'record_hex','hex'),'UTF8')::jsonb->'originals') o;
            INSERT INTO zeoerp_export_reviews
                (company_id,snapshot_id,snapshot_revision,item_id,review_revision)
            SELECT j->>'company_id',j->>'snapshot_id',1,r->>'item_id',(r->>'revision')::integer
                FROM jsonb_array_elements(convert_from(decode(j->>'record_hex','hex'),'UTF8')::jsonb->'reviews') r;
            state := 'committed'; why := 'consistent_inventory_frozen'; output := decode(j->>'result_hex','hex');
        END IF;
"""
_FREEZE_TRANSACTION = _BUSINESS_PREFIX + _FREEZE_EFFECT + _BUSINESS_SUFFIX

_READ_SNAPSHOT_EFFECT = b"""
        SELECT record_bytes INTO output FROM zeoerp_export_snapshots
            WHERE company_id=j->>'company_id' AND snapshot_id=j->>'snapshot_id' AND revision=1
              AND record_sha256=j->>'inventory_sha256'
              AND encode(sha256(record_bytes),'hex')=record_sha256;
        IF NOT FOUND THEN state := 'refused'; why := 'frozen_inventory_missing_or_digest_mismatch';
        ELSE state := 'committed'; why := 'frozen_inventory_read'; END IF;
"""
_READ_SNAPSHOT_TRANSACTION = _BUSINESS_PREFIX + _READ_SNAPSHOT_EFFECT + _BUSINESS_SUFFIX

_FREEZE_KEY_EXISTS = b"""
SELECT json_build_object('exists',EXISTS (
    SELECT 1 FROM zeoerp_business_operations b,zeoerp_input input
    WHERE b.company_id=input.value::jsonb->>'company_id'
      AND b.principal_ref=input.value::jsonb->>'caller_id'
      AND b.action=input.value::jsonb->>'action'
      AND b.idempotency_key=input.value::jsonb->>'idempotency_key'));
"""


_PUBLICATION_REQUEST_EFFECT = b"""
        IF NOT EXISTS (SELECT 1 FROM zeoerp_export_snapshots s
            WHERE s.company_id=j->>'company_id' AND s.snapshot_id=j->>'snapshot_id'
              AND s.revision=(j->>'snapshot_revision')::integer
              AND s.record_sha256=j->>'source_record_sha256'
              AND encode(sha256(s.record_bytes),'hex')=s.record_sha256
              AND convert_from(s.record_bytes,'UTF8')::jsonb->>'artifact_sha256'=j->>'artifact_sha256') THEN
            state := 'refused'; why := 'publication_snapshot_binding_mismatch';
        ELSE
            INSERT INTO zeoerp_publication_requests
                (company_id,publication_id,revision,snapshot_id,snapshot_revision,source_record_sha256,
                 package_sha256,manifest_sha256,inventory_sha256,expectations_sha256,artifact_sha256,
                 output_bytes,request_bytes,request_sha256,stage,principal_ref,authority_ref,operation_id)
            VALUES (j->>'company_id',j->>'publication_id',1,j->>'snapshot_id',(j->>'snapshot_revision')::integer,
                j->>'source_record_sha256',j->>'package_sha256',j->>'manifest_sha256',j->>'inventory_sha256',
                j->>'expectations_sha256',j->>'artifact_sha256',(j->>'output_bytes')::bigint,
                decode(j->>'request_hex','hex'),j->>'request_sha256','requested',
                j->>'caller_id',j->>'authority_ref',j->>'operation_id')
            ON CONFLICT DO NOTHING;
            GET DIAGNOSTICS n = ROW_COUNT;
            IF n=0 THEN state := 'refused'; why := 'publication_identity_already_requested';
            ELSE
                state := 'committed'; why := 'publication_proposal_requested';
                output := decode(j->>'request_hex','hex');
            END IF;
        END IF;
"""
_PUBLICATION_REQUEST_TRANSACTION = _BUSINESS_PREFIX + _PUBLICATION_REQUEST_EFFECT + _BUSINESS_SUFFIX

_PUBLICATION_READ_EFFECT = b"""
        SELECT r.request_bytes INTO output FROM zeoerp_publication_requests r
        WHERE r.company_id=j->>'company_id' AND r.publication_id=j->>'publication_id' AND r.revision=1
          AND encode(sha256(r.request_bytes),'hex')=r.request_sha256;
        IF NOT FOUND THEN state := 'refused'; why := 'publication_request_missing';
        ELSE state := 'committed'; why := 'publication_request_read'; END IF;
"""
_PUBLICATION_READ_TRANSACTION = _BUSINESS_PREFIX + _PUBLICATION_READ_EFFECT + _BUSINESS_SUFFIX
