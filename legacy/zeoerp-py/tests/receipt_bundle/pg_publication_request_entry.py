"""Real-PG requested-only publication record on a new restored synthetic fixture.

No publisher output, protected receipt, production authority or full A6 claim.
"""
from fixture_checks import require_fixture
from dataclasses import replace
from pathlib import Path
import time
import traceback
from zeoerp.authorization import AuthorizationAdapter, AuthorizationRefused, BusinessRequest, CompanyAuthority
from zeoerp.bundles import PublicationProposal
from zeoerp.persistence import ControllerDatabase, PsqlStatementError, PsqlStore, PsqlTool, _GUARD
from zeoerp.serialization import canonical_json, load_canonical_json, require_sha256
from pg_business_entry import synthetic_factory
from pg_schema_cases import _read_controller_file


def main():
    try:
        raw=_read_controller_file(3,65536);require_sha256(raw,_read_controller_file(4,128).decode().strip())
        binding=load_canonical_json(raw)
        if binding.get('schema')!='zeoerp-pg-publication-request/v1':raise ValueError('fixed publication fixture required')
        stop=float(binding['work_stop_epoch'])
        def budget():
            left=stop-time.time()
            if left<=0:raise TimeoutError('publication fixture stop')
            return min(60,left)
        target=ControllerDatabase(**binding['company_database']);tool=PsqlTool(**binding['psql_tool'])
        store=PsqlStore(target,tool,nonce_lookup_budget=budget,expected_schema_version=4)
        migration=(Path(__file__).resolve().parents[2]/'migrations/005_publication_requests.sql').read_bytes()
        store=store.apply_publication_schema(migration,timeout=budget())
        # Explicit synthetic rule extension for these two metadata-only actions.
        base_factory=synthetic_factory(target.company_id,budget)
        def factory(request,nonce):
            adapter,context=base_factory(store,request,nonce,None)
            rule=adapter._companies[target.company_id]
            rule=replace(rule,operations=rule.operations|{'bundle.publication.request','bundle.publication.read'})
            return AuthorizationAdapter(verifier=adapter._verifier,decode_context=adapter._decode,
                policy_admission=adapter._policy,companies={target.company_id:rule},ledger=store,
                clock=adapter._clock),context
        proposal=PublicationProposal(target.company_id,'publication-fixture','accountant-fixture-snapshot',1,
            binding['retained_inventory_sha256'],binding['candidate_sha256'],binding['manifest_sha256'],
            '22fd8934beee2418be6c7ed8454c12f8decc4d0703675b9617041511b8a28ad0',
            'e3b2ba31cca85e8918988216ca5ad0d90c8f1c15e636f5ae90173d7696a5aef9',
            '282358f522dd61dfbf21ec59747bd6794bec7d5b5a939855af3c439d2968c0ce',14409)
        def submit(value,key,nonce):
            request=BusinessRequest(target.company_id,'bundle.publication.request',value.publication_id,0,key,
                                    canonical_json(value.payload()))
            authority,context=factory(request,nonce)
            return store.request_publication(request,raw_context=context,authority=authority,proposal=value,timeout=budget())
        first=submit(proposal,'pub-stable-key','pub-request-first')
        require_fixture(first['status']=='committed' and first['retry'] is False)
        require_fixture(first['result']['stage']=='requested' and first['result']['complete'] is False)
        retried=submit(proposal,'pub-stable-key','pub-request-fresh-retry')
        require_fixture(retried['retry'] is True and retried['result']==first['result'])
        try:submit(proposal,'pub-stable-key','pub-request-first')
        except AuthorizationRefused:pass
        else:raise AssertionError('consumed publication nonce accepted')
        conflict=submit(replace(proposal,package_sha256='b'*64),'pub-stable-key','pub-changed-package')
        require_fixture(conflict['status']=='refused' and conflict['reason']=='business_payload_conflict')
        second=submit(replace(proposal,publication_id='second-request'),'pub-new-key','pub-duplicate-snapshot')
        require_fixture(second['status']=='refused' and second['reason']=='publication_identity_already_requested')
        mismatch=submit(replace(proposal,publication_id='wrong-binding',source_record_sha256='c'*64),
                        'pub-wrong-binding-key','pub-wrong-binding-nonce')
        require_fixture(mismatch['status']=='refused' and mismatch['reason']=='publication_snapshot_binding_mismatch')
        wrongartifact=submit(replace(proposal,publication_id='wrong-artifact',artifact_sha256='d'*64),
                             'pub-wrong-artifact-key','pub-wrong-artifact-nonce')
        require_fixture(wrongartifact['status']=='refused' and wrongartifact['reason']=='publication_snapshot_binding_mismatch')
        # Simulated process restart: fresh store object, no application cache.
        store=PsqlStore(target,tool,nonce_lookup_budget=budget,expected_schema_version=5)
        request=BusinessRequest(target.company_id,'bundle.publication.read',proposal.publication_id,1,
                                'pub-fresh-read',canonical_json({'publication_revision':1}))
        authority,context=factory(request,'pub-read-first')
        read=store.read_publication_request(request,raw_context=context,authority=authority,timeout=budget())
        require_fixture(read['status']=='committed' and read['result']['stage']=='requested')
        require_fixture(read['result']['complete'] is False and read['result']['verification']=='pending_independent_publisher')
        require_fixture(read['result']['principal_ref']=='fixture-caller' and read['result']['authority_ref']=='auth-pub-request-first')
        require_fixture(read['result']['package_sha256']==proposal.package_sha256)
        for statement in [b'TRUNCATE TABLE zeoerp_publication_requests;',
                          b"UPDATE zeoerp_publication_requests SET stage='published_frozen';",
                          b'DELETE FROM zeoerp_publication_requests;']:
            try:store._execute(store._data({})+_GUARD+statement,timeout=budget())
            except PsqlStatementError as error:require_fixture(error.exit_code==3 and error.sqlstate=='Z1001')
            else:raise AssertionError('immutable request was changed')
        state=store._execute(store._data({})+_GUARD+b"SELECT count(*)::text || ':' || min(stage) FROM zeoerp_publication_requests;",timeout=budget()).decode().strip()
        require_fixture(state=='1:requested')
        result={'status':'PASS_PUBLICATION_REQUEST_FIXTURE','scope':'REQUESTED_ONLY_NOT_PUBLISHED_RECEIPT_A4_A6',
            'state':state,'complete':False,'cases':['atomic_request','fresh_authority_retry','nonce_replay_refusal',
            'changed_payload_refusal','one_request_per_snapshot','source_record_mismatch_refusal',
            'artifact_mismatch_refusal','fresh_store_pending_read','server_attribution','truncate_update_delete_refusal']}
        result.update({key:binding[key] for key in ('source_head','source_tree','T0_epoch','E_epoch','work_stop_epoch')})
        print(canonical_json(result).decode(),end='',flush=True);return 0
    except Exception as error:
        print(canonical_json({'status':'FAIL_PUBLICATION_REQUEST_FIXTURE','error_type':type(error).__name__,
            'sqlstate':getattr(error,'sqlstate',None),'psql_exit':getattr(error,'exit_code',None),
            'frames':[{'function':f.name,'line':f.lineno} for f in traceback.extract_tb(error.__traceback__)[-4:]]}).decode(),end='',flush=True);return 1


if __name__=='__main__':raise SystemExit(main())
