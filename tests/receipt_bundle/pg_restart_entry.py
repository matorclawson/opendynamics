"""Replay an owned stopped synthetic PG fixture in a NEW controller namespace.

Not a product backup/restore endpoint or real identity/restore authorization.
The owner validates the archive, restores it, starts/stops PG and supplies fixed
FD3/4 bindings. This child exercises actual durable product APIs after restart.
"""
from fixture_checks import require_fixture
from datetime import date
from pathlib import Path
import os
import time
import traceback
from dataclasses import replace
from zeoerp.authorization import AuthorizationRefused, BusinessRequest
from zeoerp.bundles import inventory_from_retained_bytes, assemble_candidate
from zeoerp.documents import DocumentKind, ItemRef, OriginalRef, ReviewedFields
from zeoerp.media import BlobStore, ControllerNamespace
from zeoerp.money import Money
from zeoerp.persistence import ControllerDatabase, PsqlStatementError, PsqlStore, PsqlTool, _GUARD, _review_payload
from zeoerp.review import EvidenceLink, EvidenceRole, ReviewRecord
from zeoerp.serialization import canonical_json, load_canonical_json, require_sha256, sha256_bytes
from pg_schema_cases import _read_controller_file
from pg_business_entry import synthetic_factory


def main():
    descriptor=None
    try:
        raw=_read_controller_file(3,65536)
        require_sha256(raw,_read_controller_file(4,128).decode('ascii').strip())
        binding=load_canonical_json(raw)
        if binding.get('schema')!='zeoerp-pg-restart-replay/v1' or binding.get('scope')!='synthetic-restart-replay':
            raise ValueError('explicit stopped-fixture replay binding required')
        start,end,stop=(float(binding[k]) for k in ('T0_epoch','E_epoch','work_stop_epoch'))
        if not start<=time.time()<stop<=end-390 or not 0<end-start<=1800:
            raise ValueError('original clock and cleanup reserve required')
        def budget():
            remaining=stop-time.time()
            if remaining<=0:raise TimeoutError('replay work deadline')
            return min(60,remaining)
        target=ControllerDatabase(**binding['company_database']);tool=PsqlTool(**binding['psql_tool'])
        store=PsqlStore(target,tool,nonce_lookup_budget=budget,expected_schema_version=4)
        if not store.authorization_nonce_seen(company_id=target.company_id,
                issuer='synthetic-fixture-only',nonce='intake-first'):
            raise AssertionError('consumed original nonce disappeared after restart')
        originals_path=Path(binding['originals_directory'])
        descriptor=os.open(originals_path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        info=os.fstat(descriptor)
        originals=BlobStore(ControllerNamespace(target.company_id,descriptor,info.st_dev,info.st_ino,1048576))
        factory=synthetic_factory(target.company_id,budget)
        def replay(nonce,key):
            request=BusinessRequest(target.company_id,'bundle.read','accountant-fixture-snapshot',1,key,
                canonical_json({'inventory_sha256':binding['retained_inventory_sha256']}))
            authority,context=factory(store,request,nonce,None)
            result=store.read_frozen_inventory(request,raw_context=context,authority=authority,
                inventory_sha256=binding['retained_inventory_sha256'],timeout=budget())
            require_fixture(result['status']=='committed')
            retained=canonical_json(result['result'])
            require_sha256(retained,binding['retained_inventory_sha256'])
            candidate=assemble_candidate(inventory_from_retained_bytes(retained,
                binding['retained_inventory_sha256']),originals)
            require_sha256(candidate.manifest_bytes,binding['manifest_sha256'])
            require_sha256(candidate.package_bytes,binding['candidate_sha256'])
            require_fixture(candidate.ready_for_independent_verification)
            return retained,candidate
        before,candidate=replay('restart-read-first','restart-read-first-key')
        try:replay('intake-first','restart-consumed-nonce-probe')
        except AuthorizationRefused as error:
            require_fixture(str(error)=='mechanical_authority_refused')
        else:raise AssertionError('original nonce replay after restored restart accepted')
        raw_original=b'%PDF-1.4\nSynthetic ERP receipt, not customer or tax evidence.\n'
        digest=sha256_bytes(raw_original)
        original=OriginalRef(target.company_id,'receipt-a',1,'sha256-v1-'+digest,digest,len(raw_original))
        item=ItemRef(target.company_id,'reviewed-item-a',3)
        fields=ReviewedFields(DocumentKind.INVOICE,date(2026,10,31),Money(1300,'EUR',2,'fixture-v1'))
        evidence=(EvidenceLink(original,EvidenceRole.PRIMARY),)
        review=ReviewRecord(item,fields,evidence,'restart-later-review-v3','preflight','preflight',
            'synthetic correction after retained snapshot',ItemRef(target.company_id,item.item_id,2))
        request=BusinessRequest(target.company_id,'review.record',item.item_id,2,'restart-review-key',
                                canonical_json(_review_payload(review)))
        authority,context=factory(store,request,'restart-new-review',None)
        correction=store.record_review(request,raw_context=context,authority=authority,originals=originals,
            fields=fields,evidence=evidence,decision_id=review.decision_id,reason=review.reason,timeout=budget())
        require_fixture(correction['status']=='committed' and correction['result']['review_revision']==3)
        actual=store._execute(store._data({})+_GUARD+b"""
SELECT concat((SELECT current_review_revision FROM zeoerp_item_heads WHERE item_id='reviewed-item-a'),':',
              (SELECT gross_minor FROM zeoerp_review_versions WHERE item_id='reviewed-item-a' AND revision=3));
""",timeout=budget()).decode().strip()
        require_fixture(actual=='3:1300')
        after,again=replay('restart-read-after-correction','restart-read-after-correction-key')
        require_fixture(before==after and candidate.manifest_bytes==again.manifest_bytes and candidate.package_bytes==again.package_bytes)
        foreign=PsqlStore(replace(target,company_id='foreign-fixture-company'),tool,
                          nonce_lookup_budget=budget,expected_schema_version=4)
        try:foreign.authorization_nonce_seen(company_id='foreign-fixture-company',issuer='synthetic-fixture-only',nonce='x')
        except PsqlStatementError as error:
            require_fixture(error.exit_code==3 and error.sqlstate=='P0001')
        else:raise AssertionError('wrong company header disclosed a nonce result')
        result={'status':'PASS_STOPPED_FIXTURE_REPLAY','scope':'REAL_PG_RESTART_REPLAY_NOT_PRODUCT_RESTORE_AUTHORIZATION_A4_A6',
            'synthetic_authority_only':True,'retained_inventory_sha256':binding['retained_inventory_sha256'],
            'candidate_sha256':candidate.package_sha256,'candidate_bytes':len(candidate.package_bytes),
            'later_current_review':'3:1300','frozen_candidate_gross':'EUR12.50',
            'cases':['restored_consumed_nonce_retained','fresh_authority_replay_from_retained_versions',
                     'consumed_nonce_refused_after_restart','later_review_correction_persisted',
                     'prior_frozen_record_and_package_unchanged','wrong_company_header_refused']}
        result.update({k:binding[k] for k in ('source_head','source_tree','T0_epoch','E_epoch','work_stop_epoch')})
        print(canonical_json(result).decode(),end='',flush=True);return 0
    except Exception as error:
        print(canonical_json({'status':'FAIL_STOPPED_FIXTURE_REPLAY','error_type':type(error).__name__,
            'sqlstate':getattr(error,'sqlstate',None),'psql_exit':getattr(error,'exit_code',None),
            'frames':[{'function':v.name,'line':v.lineno} for v in traceback.extract_tb(error.__traceback__)[-4:]]}).decode(),end='',flush=True);return 1
    finally:
        if descriptor is not None:os.close(descriptor)


if __name__=='__main__':
    raise SystemExit(main())
