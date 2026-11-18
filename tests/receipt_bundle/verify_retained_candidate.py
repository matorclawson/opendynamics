"""Independent retained-fixture verification entry. Imports no product modules.

FD3/4 are fixed owner-controller binding/digest; no untrusted package field
selects verifier, oracle, input path or approved scope. Synthetic-only scope.
"""
from dataclasses import asdict
import fcntl
import io
import os
from pathlib import Path
import stat
import sys
import time
import zipfile
from expected_pg_snapshot04 import expectations
from independent_verifier import canonical, decode, sha, require, require_hash, VerificationRefused, verify_candidate


def inherited(fd,maximum):
    before=os.fstat(fd)
    require(stat.S_ISREG(before.st_mode) and fcntl.fcntl(fd,fcntl.F_GETFL)&os.O_ACCMODE==os.O_RDONLY,'controller_readonly_regular_fd')
    raw=os.pread(fd,maximum+1,0);after=os.fstat(fd)
    require(len(raw)<=maximum and (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns)==
            (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns),'stable_bounded_controller_bytes')
    return raw


def rewrite(package,changes):
    """Adversarial fixture: repair ALL manifest member hashes after tampering."""
    with zipfile.ZipFile(io.BytesIO(package)) as z:
        files={name:z.read(name) for name in z.namelist()}
    changes(files)
    manifest=decode(files['manifest.json'])
    manifest['inventory_sha256']=sha(files['inventory.json'])
    manifest['members']=[{'path':name,'byte_count':str(len(raw)),'sha256':sha(raw)}
                         for name,raw in sorted(files.items()) if name!='manifest.json']
    files['manifest.json']=canonical(manifest)
    output=io.BytesIO()
    with zipfile.ZipFile(output,'w',compression=zipfile.ZIP_STORED) as z:
        for name,raw in sorted(files.items()):
            info=zipfile.ZipInfo(name,date_time=(1980,1,1,0,0,0));info.external_attr=0o600<<16
            z.writestr(info,raw)
    return output.getvalue()


def main():
    import traceback
    try:
        raw=inherited(3,65536);require_hash(raw,inherited(4,128).decode().strip());binding=decode(raw)
        require(binding['schema']=='zeoerp-retained-candidate-verification/v1','fixed_fixture_binding')
        require(binding['candidate_source_head']=='1ae64f5aeb43a9ca5ad17f74feb947609995508e','fixed_candidate_source')
        require(time.time()<float(binding['work_stop_epoch']),'verification_work_deadline')
        evidence=Path(binding['evidence_directory']);evidence.mkdir(mode=0o700)
        # Generate and retain every independently authored permitted outcome
        # BEFORE opening candidate bytes. No product or retained record input.
        oracles=[]
        for r in (1,2):
            for c in (1,2):
                expected=expectations(r,c);digest=sha(expected)
                path=evidence/f'expected-review{r}-catalogue{c}.json'
                with path.open('xb') as f:f.write(expected);f.flush();os.fsync(f.fileno())
                oracles.append((r,c,expected,digest))
        with (evidence/'ORACLE-PINS.json').open('x') as f:
            import json
            json.dump({'phase':'EXPECTATIONS_COMPLETE_BEFORE_CANDIDATE_OPEN',
                       'oracles':[{'review':r,'catalogue':c,'sha256':h} for r,c,_,h in oracles]},f)
            f.write('\n');f.flush();os.fsync(f.fileno())
        path=Path(binding['candidate_path']);fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        try:package=inherited(fd,1048576)
        finally:os.close(fd)
        require_hash(package,binding['candidate_sha256'])
        matches=[];refused=[]
        for r,c,expected,digest in oracles:
            try:verified=verify_candidate(package,expected,digest);matches.append((r,c,expected,digest,verified))
            except VerificationRefused as error:refused.append({'review':r,'catalogue':c,'reason':str(error)})
        require(len(matches)==1,'exactly_one_independently_permitted_full_scope')
        r,c,expected,digest,verified=matches[0];negatives=[]
        def negative(name,changed,wanted,expected_raw=expected,expected_sha=digest):
            try:verify_candidate(changed,expected_raw,expected_sha)
            except VerificationRefused as error:
                require(str(error)==wanted,'negative_refusal_reason_mismatch')
                negatives.append({'case':name,'refusal':str(error)})
            else:raise AssertionError('adversarial fixture unexpectedly accepted: '+name)
        negative('wrong_external_expectation_digest',package,'independent_digest_mismatch',expected_sha='0'*64)
        def total(files):
            value=decode(files['totals.json']);value['per_currency']['EUR']='99.99';files['totals.json']=canonical(value)
        negative('rehashed_unexplained_total',rewrite(package,total),'independent_totals')
        def period(files):
            value=decode(files['scope.json']);value['period']['start']='2026-09-01';files['scope.json']=canonical(value)
        negative('rehashed_wrong_period',rewrite(package,period),'independent_scope_mismatch')
        def omitted(files):
            value=decode(files['inventory.json']);value['excluded'].pop();files['inventory.json']=canonical(value)
        negative('rehashed_silently_omitted_exclusion',rewrite(package,omitted),'independent_inventory_mismatch')
        def original(files):
            name=next(name for name in files if name.startswith('originals/'));files[name]=b'X'+files[name][1:]
        negative('rehashed_corrupt_original_member',rewrite(package,original),'independent_digest_mismatch')
        def all_original_bindings(files):
            old=next(name for name in files if name.startswith('originals/'))
            data=b'X'+files.pop(old)[1:];new_digest=sha(data);old_digest=old.split('/')[1][:-4]
            for name in list(files):
                if name.endswith('.json'):files[name]=files[name].replace(old_digest.encode(),new_digest.encode())
            files['originals/'+new_digest+'.bin']=data
        negative('replaced_original_and_rehashed_all_bindings',rewrite(package,all_original_bindings),'independent_inventory_mismatch')
        def amounts(files):
            inventory=decode(files['inventory.json']);gross=inventory['included'][0]['review']['fields']['gross']
            gross.update(minor_units='9999',amount='99.99');files['inventory.json']=canonical(inventory)
            versions=decode(files['source-versions.json'])
            for review in versions['reviews']:
                if review['item']['item_id']=='reviewed-item-a':review['fields']['gross']=gross
            files['source-versions.json']=canonical(versions);total(files)
            files['reviewed.csv']=files['reviewed.csv'].replace(b',12.50,',b',99.99,')
        negative('rehashed_selfconsistent_review_total_csv_change',rewrite(package,amounts),'independent_inventory_mismatch')
        require(not any(name=='zeoerp' or name.startswith('zeoerp.') for name in sys.modules),'no_product_imports')
        require(time.time()<float(binding['work_stop_epoch']),'verification_work_deadline')
        result={'status':'PASS_INDEPENDENT_CANDIDATE_FIXTURE','scope':'FIXTURE_EXPECTED_SCOPE_NOT_CURRENT_AUTHORITY_PROTECTED_PUBLICATION_A4_A6',
                'verified':asdict(verified),'matched_race_outcome':{'review':r,'catalogue':c},
                'other_oracle_refusals':refused,'negative_cases':negatives,'no_product_imports':True,
                'candidate_source_head':binding['candidate_source_head'],'verifier_source_head':binding['verifier_source_head']}
        print(canonical(result).decode(),end='',flush=True);return 0
    except Exception as error:
        print(canonical({'status':'FAIL_INDEPENDENT_CANDIDATE_FIXTURE','error_type':type(error).__name__,
            'refusal':str(error) if isinstance(error,VerificationRefused) else None,
            'frames':[{'function':v.name,'line':v.lineno} for v in traceback.extract_tb(error.__traceback__)[-4:]]}).decode(),end='',flush=True);return 1


if __name__=='__main__':
    raise SystemExit(main())
