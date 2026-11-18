"""Finite independent oracle for the explicitly synthetic PG snapshot04.

No product imports, package reads, retained-record reads or product-selected
expectations. These literals describe the already-authored fixture operations;
the two authorized concurrent races each have two possible winners. Enumerate
all four complete permitted inventories before opening the candidate. This is
not a production approval, general accountant oracle or CLI artifact pin.
"""
import hashlib
import json

COMPANY = 'synthetic-business-20261101'
SOURCE_ARTIFACT_SHA256 = '282358f522dd61dfbf21ec59747bd6794bec7d5b5a939855af3c439d2968c0ce'
ORIGINAL = b'%PDF-1.4\nSynthetic ERP receipt, not customer or tax evidence.\n'


def canonical(value):
    return (json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False)+'\n').encode()


def expectations(review_winner, catalogue_winner):
    if review_winner not in (1,2) or catalogue_winner not in (1,2):
        raise ValueError('only the two fixed concurrent fixture operations exist')
    digest=hashlib.sha256(ORIGINAL).hexdigest()
    def original(document):
        return {'company_id':COMPANY,'document_id':document,'document_version':1,
            'blob_id':'sha256-v1-'+digest,'blob_version':'sha256-v1','sha256':digest,
            'byte_count':str(len(ORIGINAL)),'package_path':'originals/'+digest+'.bin'}
    originals=[original(n) for n in ('receipt-a','receipt-b','receipt-race')]
    def item(name,revision):
        return {'company_id':COMPANY,'item_id':name,'review_revision':revision}
    included_item=item('reviewed-item-a',2)
    fields={'kind':'invoice','issue_date':'2026-10-31','gross':{'minor_units':'1250','amount':'12.50',
        'currency':'EUR','scale':2,'policy_version':'fixture-v1'},'net':None,'tax':None,'credit_for':None}
    review={'item':included_item,'decision_id':'review-race-'+str(review_winner),
        'principal_ref':'fixture-approver','authority_ref':'auth-review-race-nonce-'+str(review_winner),
        'reason':'synthetic attributable correction','previous':item('reviewed-item-a',1),
        'fields':fields,'evidence':[{'role':'primary','original':originals[0]}]}
    catalogue={'item':included_item,'catalogue_revision':2,'decision_id':'catalogue-race-'+str(catalogue_winner),
        'principal_ref':'fixture-approver','authority_ref':'auth-catalogue-race-nonce-'+str(catalogue_winner),
        'state':'verified','duplicate_state':'distinct_item','reason':'synthetic independent catalogue review'}
    inventory={name:[] for name in ('included','supporting','excluded','unresolved','suspected_duplicates',
                                    'out_of_period','unreviewed_originals')}
    inventory['included']=[{'review':review,'catalogue':catalogue}]
    for document in ('receipt-b','receipt-race'):
        ref=item('excluded-'+document,1)
        reason='synthetic controls explicitly excluded from accountant period'
        r={'item':ref,'decision_id':'exclude-review-'+document,'principal_ref':'fixture-approver',
            'authority_ref':'auth-exclude-review-nonce-'+document,'reason':reason,'previous':None,
            'fields':{'kind':'unsupported','issue_date':None,'gross':None,'net':None,'tax':None,'credit_for':None},
            'evidence':[{'role':'primary','original':original(document)}]}
        c={'item':ref,'catalogue_revision':1,'decision_id':'exclude-catalogue-'+document,
            'principal_ref':'fixture-approver','authority_ref':'auth-exclude-catalogue-nonce-'+document,
            'state':'excluded','duplicate_state':'not_assessed','reason':reason}
        inventory['excluded'].append({'review':r,'catalogue':c})
    def submission(nonce, disposition, reason):
        identity={'company_id':COMPANY,'issuer':'synthetic-fixture-only','nonce':nonce}
        return {'attempt_id':hashlib.sha256(canonical(identity)).hexdigest(),
                'principal_ref':'fixture-caller','disposition':disposition,'reason_ref':reason}
    plan={'receipt-a':[('intake-first','submitted','original_registered'),
                       ('intake-fresh-authority-retry','retry','original_registered'),
                       ('changed-payload','refused','business_payload_conflict')],
          'receipt-b':[('same-bytes-distinct-document','submitted','original_registered')],
          'receipt-race':[('simultaneous-unused-nonce','submitted','original_registered')]}
    provenance={'documents':[{'document_id':name,'document_version':1,
        'provenance_ref':'independent-synthetic-fixture-v1',
        'submissions':sorted([submission(*v) for v in plan[name]],key=lambda v:v['attempt_id'])}
        for name in ('receipt-a','receipt-b','receipt-race')]}
    completeness={'ready_for_independent_verification':True,'unresolved':[],
        'checked':['exact retained original bytes and SHA256','typed links and review/catalogue versions',
                   'half-open issue-date period','global included credit targets','distinct included business-item totals per currency'],
        'limits':['only recorded documents in this retained inventory; missing real-world documents unknown',
                  'no bank association, accounting posting, tax correctness, statutory completeness or accountant approval',
                  'private candidate requires independent expected-scope/current-authority verification and protected receipt']}
    return canonical({'schema':'zeoerp-fixture-expectations/v1','company_id':COMPANY,
        'snapshot_id':'accountant-fixture-snapshot','product_version':'synthetic-fixture-v1',
        'artifact_sha256':SOURCE_ARTIFACT_SHA256,'schema_version':4,
        'period':{'start':'2026-10-01','end_exclusive':'2026-11-01','timezone':'UTC','rule':'issue_date_half_open'},
        'company_identity':{'company_id':COMPANY,'name':'Synthetic ERP fixture company'},
        'completeness':completeness,'inventory':inventory,'originals':originals,
        'original_provenance':provenance,'per_currency_totals':{'EUR':'12.50'},
        'approved_scope_ref':'ERP02-synthetic-snapshot04-fixed-operation-plan',
        'independent_fixture_ref':'PG1ae64f5-literals-four-permitted-race-outcomes'})
