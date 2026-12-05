"""Synthetic oracle/publication cases; no Core/PG/production-authority proof.

Expected data is independently written from fixture inputs BEFORE assembling the
product. Never derive expected inventory/totals/provenance from product output.
The fake admission checks mechanics only and is not an actual Runtime grant.
"""
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
import zipfile

from independent_verifier import canonical, decode, sha, VerificationRefused, verify_candidate, verify_published
from fixture_publisher import CurrentAdmission, FixturePublisher, ProtectedNamespace
from zeoerp.bundles import SnapshotInventory, CatalogueVersion, assemble_candidate
from zeoerp.catalogue import CatalogueRecord, CatalogueState, DuplicateState
from zeoerp.documents import OriginalRef, ItemRef, ReviewedFields, DocumentKind
from zeoerp.media import BlobStore, ControllerNamespace
from zeoerp.money import Money
from zeoerp.review import ReviewRecord, EvidenceLink, EvidenceRole


class FixturePublicationScenarios(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.namespaces = {}
        for name in ('originals','outputs','receipts'):
            path = self.root/name; path.mkdir(mode=0o700)
            fd = os.open(path,os.O_RDONLY|os.O_DIRECTORY)
            self.addCleanup(os.close,fd)
            st = os.fstat(fd)
            self.namespaces[name] = ProtectedNamespace(fd,st.st_dev,st.st_ino,st.st_uid)
        ns = self.namespaces['originals']
        originals = BlobStore(ControllerNamespace('fixture-a',ns.directory_fd,ns.device,ns.inode,1024**2))
        raw = b'%PDF-1.4\nindependent synthetic accountant fixture\n'
        digest = sha(raw)
        # Independent oracle values come only from these known fixture inputs.
        original_json = {'company_id':'fixture-a','document_id':'doc-a','document_version':1,
            'blob_id':'sha256-v1-'+digest,'blob_version':'sha256-v1','sha256':digest,'byte_count':str(len(raw)),
            'package_path':'originals/'+digest+'.bin'}
        ref_json = {'company_id':'fixture-a','item_id':'item-a','review_revision':1}
        review_json = {'item':ref_json,'decision_id':'review-a','principal_ref':'fixture-human',
            'authority_ref':'fixture-review-authority','reason':'synthetic review','previous':None,
            'fields':{'kind':'invoice','issue_date':'2026-10-31','gross':{'minor_units':'1234','amount':'12.34',
                'currency':'EUR','scale':2,'policy_version':'fixture-v1'},'net':None,'tax':None,'credit_for':None},
            'evidence':[{'role':'primary','original':original_json}]}
        catalogue_json = {'item':ref_json,'catalogue_revision':1,'decision_id':'catalogue-a',
            'principal_ref':'fixture-cataloguer','authority_ref':'fixture-catalogue-authority',
            'state':'verified','duplicate_state':'distinct_item','reason':'synthetic catalogue'}
        inventory = {name:[] for name in ('included','supporting','excluded','unresolved','suspected_duplicates',
                                           'out_of_period','unreviewed_originals')}
        inventory['included'] = [{'review':review_json,'catalogue':catalogue_json}]
        provenance = {'documents':[{'document_id':'doc-a','document_version':1,'provenance_ref':'fixture-input-a',
            'submissions':[{'attempt_id':'submission-a','principal_ref':'fixture-agent','disposition':'submitted',
                            'reason_ref':'original_registered'}]}]}
        identity = {'company_id':'fixture-a','name':'Synthetic company, not a customer'}
        completeness = {'ready_for_independent_verification':True,'unresolved':[],
            'checked':['exact retained original bytes and SHA256','typed links and review/catalogue versions',
                       'half-open issue-date period','global included credit targets','distinct included business-item totals per currency'],
            'limits':['only recorded documents in this retained inventory; missing real-world documents unknown',
                      'no bank association, accounting posting, tax correctness, statutory completeness or accountant approval',
                      'private candidate requires independent expected-scope/current-authority verification and protected receipt']}
        self.expected_bytes = canonical({'schema':'zeoerp-fixture-expectations/v1','company_id':'fixture-a',
            'snapshot_id':'snapshot-a','product_version':'synthetic-v1','artifact_sha256':'f'*64,'schema_version':4,
            'period':{'start':'2026-10-01','end_exclusive':'2026-11-01','timezone':'UTC','rule':'issue_date_half_open'},
            'company_identity':identity,'completeness':completeness,'inventory':inventory,
            'originals':[original_json],'original_provenance':provenance,'per_currency_totals':{'EUR':'12.34'},
            'approved_scope_ref':'independently-authored-fixture-scope','independent_fixture_ref':'fixture-inputs-not-product-output'})
        self.expected_sha = sha(self.expected_bytes)
        originals.put(raw)
        original = OriginalRef('fixture-a','doc-a',1,'sha256-v1-'+digest,digest,len(raw))
        item = ItemRef('fixture-a','item-a',1)
        review = ReviewRecord(item,ReviewedFields(DocumentKind.INVOICE,date(2026,10,31),Money(1234,'EUR',2,'fixture-v1')),
            (EvidenceLink(original,EvidenceRole.PRIMARY),),'review-a','fixture-human','fixture-review-authority','synthetic review')
        catalogue = CatalogueVersion(CatalogueRecord(item,'catalogue-a','fixture-cataloguer',
            'fixture-catalogue-authority',CatalogueState.VERIFIED,DuplicateState.DISTINCT_ITEM,'synthetic catalogue'),1)
        snapshot = SnapshotInventory('fixture-a','snapshot-a',canonical(identity),canonical(provenance),
            date(2026,10,1),date(2026,11,1),'synthetic-v1','f'*64,4,(review,),(catalogue,),(original,))
        self.candidate = assemble_candidate(snapshot,originals)
        self.now = datetime(2026,10,31,15,tzinfo=timezone.utc)
        self.refuse_phase = None
        self.phases = []
        self.bad_company = False
        self.expired = False
        def fixture_admission(binding,context,phase,now):
            self.phases.append(phase)
            if self.refuse_phase==phase:
                raise RuntimeError('synthetic authority refusal; never real context')
            return CurrentAdmission('other-company' if self.bad_company else binding.company_id,binding.snapshot_id,
                binding.digest(),'synthetic-authority-only','synthetic-human-only','synthetic-admission-only',
                'synthetic-nonce-claim-NOT-actual-ledger','synthetic-policy',now if self.expired else now+timedelta(seconds=60))
        self.publisher = FixturePublisher(outputs=self.namespaces['outputs'],receipts=self.namespaces['receipts'],
            expected_bytes=self.expected_bytes,expected_sha256=self.expected_sha,current_admission=fixture_admission,
            clock=lambda:self.now,remaining_budget=lambda:120)

    def publish(self):
        return self.publisher.publish(self.candidate.package_bytes,opaque_context=b'synthetic context only')

    def tamper_and_rehash_manifest(self,name,replacement):
        with zipfile.ZipFile(io.BytesIO(self.candidate.package_bytes)) as original:
            files = {v:original.read(v) for v in original.namelist()}
        files[name] = replacement
        manifest = decode(files['manifest.json'])
        for member in manifest['members']:
            if member['path']==name:
                member['byte_count']=str(len(replacement)); member['sha256']=sha(replacement)
        files['manifest.json']=canonical(manifest)
        output = io.BytesIO()
        with zipfile.ZipFile(output,'w') as changed:
            for key,value in files.items(): changed.writestr(key,value)
        return output.getvalue()

    def test_independent_scope_and_unsigned_protected_receipt_positive(self):
        verify_candidate(self.candidate.package_bytes,self.expected_bytes,self.expected_sha)
        published = self.publish()
        verify_published(self.candidate.package_bytes,published.receipt_bytes,published.receipt_sha256,
                         self.expected_bytes,self.expected_sha)
        self.assertFalse(published.reconciled_existing)
        self.assertIn('before_receipt_commit',self.phases)
        output = self.root/'outputs'/published.output_name
        receipt = self.root/'receipts'/published.receipt_name
        identities = output.stat().st_ino,receipt.stat().st_ino
        again = self.publish()
        self.assertTrue(again.reconciled_existing)
        self.assertEqual((output.stat().st_ino,receipt.stat().st_ino),identities)
        self.assertEqual(again.receipt_sha256,published.receipt_sha256)

    def test_rehashed_corrupt_original_and_totals_still_refuse(self):
        expected = decode(self.expected_bytes)
        original = expected['originals'][0]
        wrong_original = self.tamper_and_rehash_manifest(original['package_path'],b'x'*int(original['byte_count']))
        wrong_totals = self.tamper_and_rehash_manifest('totals.json',canonical({'per_currency':{'EUR':'99.99'},
            'basis':'signed gross of distinct included business-item review versions, once each; no FX',
            'included_item_versions':[{'company_id':'fixture-a','item_id':'item-a','review_revision':1}]}))
        for data in (wrong_original,wrong_totals):
            with self.assertRaises(VerificationRefused): verify_candidate(data,self.expected_bytes,self.expected_sha)

    def test_forged_receipt_cannot_replace_independent_receipt_pin(self):
        published = self.publish()
        forged = decode(published.receipt_bytes); forged['authority_ref']='forged-label'
        with self.assertRaises(VerificationRefused):
            verify_published(self.candidate.package_bytes,canonical(forged),published.receipt_sha256,
                             self.expected_bytes,self.expected_sha)

    def test_before_output_refusal_exposes_no_complete_files(self):
        self.refuse_phase='before_output_commit'
        with self.assertRaises(VerificationRefused): self.publish()
        self.assertEqual(list((self.root/'outputs').iterdir()),[])
        self.assertEqual(list((self.root/'receipts').iterdir()),[])

    def test_after_output_before_receipt_recovers_same_immutable_output(self):
        self.refuse_phase='before_receipt_commit'
        sentinel = self.root/'outputs'/'unrelated-sentinel'; sentinel.write_bytes(b'preserved')
        with self.assertRaises(VerificationRefused): self.publish()
        outputs = [p for p in (self.root/'outputs').iterdir() if p.name.endswith('.zip')]
        self.assertEqual(len(outputs),1)
        inode = outputs[0].stat().st_ino
        self.assertEqual(list((self.root/'receipts').iterdir()),[])
        self.refuse_phase=None
        resumed = self.publish()
        self.assertTrue(resumed.reconciled_existing)
        self.assertEqual((self.root/'outputs'/resumed.output_name).stat().st_ino,inode)
        self.assertEqual(sentinel.read_bytes(),b'preserved')

    def test_after_receipt_before_return_recovers_first_receipt(self):
        self.refuse_phase='before_success_return'
        with self.assertRaises(VerificationRefused): self.publish()
        receipt = next((self.root/'receipts').iterdir())
        before = receipt.read_bytes(); inode=receipt.stat().st_ino
        self.refuse_phase=None
        resumed = self.publish()
        self.assertTrue(resumed.reconciled_existing)
        self.assertEqual(resumed.receipt_bytes,before)
        self.assertEqual(receipt.stat().st_ino,inode)

    def test_wrong_company_expired_admission_missing_or_corrupt_output_refuse(self):
        self.bad_company=True
        with self.assertRaises(VerificationRefused): self.publish()
        self.bad_company=False
        self.expired=True
        with self.assertRaises(VerificationRefused): self.publish()
        self.expired=False
        published=self.publish()
        output=self.root/'outputs'/published.output_name
        output.write_bytes(b'corrupt committed package')
        with self.assertRaises(VerificationRefused): self.publish()
        output.unlink()
        with self.assertRaises(VerificationRefused): self.publish()
