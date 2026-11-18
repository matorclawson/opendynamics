"""Owner-controller entry for real PG business operations with synthetic authority.

The opaque in-memory contexts below are fixture doubles only: no Core issuer,
production authentication, human approval or A2 acceptance is implemented here.
The verifier reads the actual current company PG nonce ledger; its context map
is only request binding, never a second nonce-consumption ledger.
"""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import time
from types import SimpleNamespace

from zeoerp.authorization import AuthorizationAdapter, CompanyAuthority, PolicyDecision
from zeoerp.media import BlobStore, ControllerNamespace
from zeoerp.persistence import ControllerDatabase, PsqlStore, PsqlTool
from zeoerp.serialization import canonical_json, load_canonical_json, require_sha256
from pg_schema_cases import _read_controller_file
from pg_intake_cases import (run_new_disposable_intake_cases, run_review_cas_cases,
                             run_catalogue_cases, run_resolution_cases, run_resolution_digest_cases,
                             run_snapshot_case)


@dataclass(frozen=True)
class FixtureId:
    value: str


def synthetic_factory(company, budget):
    """Inject per-request opaque contexts, with no externally usable authority."""
    rule = CompanyAuthority(company, FixtureId('fixture-org'), FixtureId('fixture-connection'),
        FixtureId('fixture-revision'), frozenset({'document.submit', 'review.record', 'catalogue.record',
                  'effect.resolve', 'bundle.freeze', 'bundle.read'}),
        frozenset({'fixture-caller'}), frozenset({'fixture-approver'}))

    def factory(current_store, request, nonce, rendezvous):
        if current_store._target.company_id != company or request.company_id != company:
            raise ValueError('fixture company binding mismatch')
        now = datetime.now(timezone.utc)
        token = os.urandom(32)
        auth = SimpleNamespace(issuer='synthetic-fixture-only', nonce=nonce,
            issued_at=now-timedelta(seconds=1), expires_at=now+timedelta(seconds=min(300,budget())),
            idempotency_key=FixtureId(request.idempotency_key), authorization_id=FixtureId('auth-'+nonce),
            approval_refs=('fixture-approval',), attempt_id=FixtureId('attempt-'+nonce),
            runtime_binding_id=FixtureId('binding-'+nonce))
        expected_digest = request.digest()

        def decode(raw):
            if raw != token:
                raise ValueError('unknown fixture context')
            return auth

        class SyntheticVerifier:
            def verify(self, **values):
                valid = (values['authorization'] is auth and
                    values['organization_id'] == rule.organization_id and
                    values['connection_id'] == rule.connection_id and
                    values['connector_revision'] == rule.connector_revision and
                    values['request_digest'] == expected_digest and
                    values['operation_id'] == request.operation)
                seen = values['seen_nonces'].has_authorization_nonce(
                    organization_id=values['organization_id'], nonce=auth.nonce)
                return SimpleNamespace(authorized=bool(valid and not seen),
                    organization_id=rule.organization_id, connection_id=rule.connection_id,
                    connector_revision=rule.connector_revision, operation_id=FixtureId(request.operation),
                    request_digest=expected_digest, checked_at=values['now'], authorization_id=auth.authorization_id)

        def policy(value, checked_request, checked_at):
            if value is not auth or checked_request.digest() != expected_digest:
                return PolicyDecision(False)
            if checked_request.operation == 'effect.resolve':
                # Explicitly seeded negative-test dispositions are admitted only
                # for these exact fixture targets. This is not a real approval.
                data = load_canonical_json(checked_request.payload_json)
                expected_evidence = {'uncertain-fixture-nonce': 'controller-fixture-no-business-effect',
                    'changed-B-ambiguous-nonce': 'controller-known-A-commit-B-no-effect',
                    'matching-A-ambiguous-nonce': 'controller-known-A-commit-B-no-effect'}
                if (data.get('evidence_ref') != expected_evidence.get(data.get('target_nonce'))
                    or data.get('target_nonce') not in expected_evidence
                    or data.get('target_issuer') != 'synthetic-fixture-only'
                    or data.get('target_operation_id') != checked_request.resource_ref
                    or data.get('disposition') not in {'still_ambiguous','resolved_failed','resolved_committed'}):
                    return PolicyDecision(False)
                from zeoerp.persistence import _GUARD
                count = current_store._execute(current_store._data(data)+_GUARD+b"""
SELECT count(*) FROM zeoerp_effect_claims c,zeoerp_input i
WHERE c.company_id=i.value::jsonb->>'company_id'
 AND c.admitted_issuer=i.value::jsonb->>'target_issuer'
 AND c.nonce=i.value::jsonb->>'target_nonce'
 AND c.operation_id=i.value::jsonb->>'target_operation_id'
 AND c.operation_digest=i.value::jsonb->>'target_request_digest';
""", timeout=budget()).decode().strip()
                if count != '1':
                    return PolicyDecision(False)
            if rendezvous is not None:
                rendezvous.wait(timeout=min(20, budget()))
            return PolicyDecision(True, 'fixture-caller', 'fixture-approver',
                                  'fixture-approval', 'fixture-admission-only', 'fixture-policy-v1')

        return AuthorizationAdapter(verifier=SyntheticVerifier(), decode_context=decode,
            policy_admission=policy, companies={company: rule}, ledger=current_store,
            clock=lambda: datetime.now(timezone.utc)), token
    return factory


def main():
    import re
    import traceback
    descriptor = None
    try:
        raw = _read_controller_file(3, 65536)
        require_sha256(raw, _read_controller_file(4,128).decode('ascii').strip())
        binding = load_canonical_json(raw)
        if binding.get('schema') != 'zeoerp-pg-business-fixture/v1' or binding.get('scope') != 'synthetic-business-fixture':
            raise ValueError('explicit owner synthetic business fixture required')
        times=[]
        for key in ('T0_epoch','E_epoch','work_stop_epoch'):
            if not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?',binding[key]):
                raise ValueError('native decimal original clock required')
            times.append(float(binding[key]))
        t0,end,stop=times
        if not t0 <= time.time() < stop <= end-390 or not 0 < end-t0 <= 1800:
            raise ValueError('same original and PG cleanup reserve required')
        def budget():
            remaining=stop-time.time()
            if remaining<=0:
                raise TimeoutError('business fixture work bound')
            return min(60,remaining)
        target=ControllerDatabase(**binding['company_database'])
        tool=PsqlTool(**binding['psql_tool'])
        originals_path=Path(binding['originals_directory'])
        if not originals_path.is_absolute() or originals_path.exists():
            raise ValueError('new independent fixture original namespace required')
        originals_path.mkdir(mode=0o700)
        descriptor=os.open(originals_path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        stat=os.fstat(descriptor)
        originals=BlobStore(ControllerNamespace(target.company_id,descriptor,stat.st_dev,stat.st_ino,1048576))
        factory=synthetic_factory(target.company_id,budget)
        root=Path(__file__).resolve().parents[2]
        store=PsqlStore(target,tool,nonce_lookup_budget=budget)
        intake=run_new_disposable_intake_cases(store,
            initial_schema=(root/'migrations/001_receipt_evidence.sql').read_bytes(),
            workflow_schema=(root/'migrations/002_workflow_operations.sql').read_bytes(),
            originals=originals,authority_factory=factory,remaining_budget=budget)
        store=PsqlStore(target,tool,nonce_lookup_budget=budget,expected_schema_version=2)
        review=run_review_cas_cases(store,originals=originals,authority_factory=factory,remaining_budget=budget)
        catalogue=run_catalogue_cases(store,
            catalogue_schema=(root/'migrations/003_catalogue_versions.sql').read_bytes(),
            authority_factory=factory,remaining_budget=budget)
        store=PsqlStore(target,tool,nonce_lookup_budget=budget,expected_schema_version=3)
        resolution=run_resolution_cases(store,authority_factory=factory,remaining_budget=budget)
        resolution_digest=run_resolution_digest_cases(store,authority_factory=factory,remaining_budget=budget)
        snapshot=run_snapshot_case(store,
            snapshot_schema=(root/'migrations/004_frozen_inventory.sql').read_bytes(),
            originals=originals,authority_factory=factory,
            artifact_sha256=binding['fixture_source_artifact_sha256'],remaining_budget=budget)
        candidate=snapshot.pop('private_candidate')
        retained=snapshot.pop('private_retained_inventory')
        artifacts=Path(binding['fixture_artifact_directory'])
        if not artifacts.is_absolute() or artifacts.exists():
            raise ValueError('new fixture artifact namespace required')
        artifacts.mkdir(mode=0o700)
        for name,content in [('PRIVATE-CANDIDATE.zip',candidate.package_bytes),
                             ('CANDIDATE-MANIFEST.json',candidate.manifest_bytes),
                             ('RETAINED-INVENTORY.json',retained)]:
            if len(content)>1048576:
                raise ValueError('fixture artifact bound exceeded')
            with (artifacts/name).open('xb') as output:
                output.write(content);output.flush();os.fsync(output.fileno())
        result={'status':'PASS_BUSINESS_FIXTURE','scope':'REAL_PG_BUSINESS_SYNTHETIC_AUTHORITY_NOT_A1_A8',
                'synthetic_authority_only':True,'cases':{'intake':intake,'review':review,'catalogue':catalogue,
                    'resolution':resolution,'resolution_digest':resolution_digest,'snapshot':snapshot}}
        result.update({key:binding[key] for key in ('source_head','source_tree','T0_epoch','E_epoch','work_stop_epoch')})
        print(canonical_json(result).decode(),end='',flush=True)
        return 0
    except Exception as error:
        print(canonical_json({'status':'FAIL_BUSINESS_FIXTURE','error_type':type(error).__name__,
            'sqlstate':getattr(error,'sqlstate',None),'psql_exit':getattr(error,'exit_code',None),
            'frames':[{'function':frame.name,'line':frame.lineno}
                      for frame in traceback.extract_tb(error.__traceback__)[-4:]]}).decode(),end='',flush=True)
        return 1
    finally:
        if descriptor is not None:
            os.close(descriptor)


if __name__=='__main__':
    raise SystemExit(main())
