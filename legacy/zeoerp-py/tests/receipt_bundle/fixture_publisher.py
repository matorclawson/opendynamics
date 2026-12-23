"""Controller-owned unsigned S2 fixture publisher; imports NO product code.

Root must admit this exact tool and sole-writer namespace outside product/PG
write roots. The product child receives neither protected receipt FD nor writer.
Current-policy/identity/nonce-ledger admission is injected by the admitted host;
this module cannot issue it. Same-UID unsandboxed limitations remain explicit.
This is source for synthetic fixtures, never a production signer or service.
"""
from dataclasses import dataclass
from datetime import datetime
import os
import stat
import uuid

from independent_verifier import (FORMAT, VerificationRefused, canonical, decode,
                                  require, sha, verify_candidate, verify_published)


class PublicationUnknown(RuntimeError):
    """Keep exact output/receipt/attempt custody; reconcile without overwriting."""


@dataclass(frozen=True)
class ProtectedNamespace:
    directory_fd: int
    device: int
    inode: int
    owner_uid: int

    def check(self):
        info = os.fstat(self.directory_fd)
        require(stat.S_ISDIR(info.st_mode) and (info.st_dev,info.st_ino,info.st_uid)==(
            self.device,self.inode,self.owner_uid) and stat.S_IMODE(info.st_mode)&0o077==0,
            "protected_fixture_namespace_identity")


@dataclass(frozen=True)
class PublicationBinding:
    company_id: str
    snapshot_id: str
    output_sha256: str
    manifest_sha256: str
    inventory_sha256: str
    expectations_sha256: str
    artifact_sha256: str
    approved_scope_ref: str

    def digest(self):
        return sha(canonical(vars(self)))


@dataclass(frozen=True)
class CurrentAdmission:
    """Facts returned by Root's actual verifier/policy/ledger, NOT bearer proof."""
    company_id: str
    snapshot_id: str
    binding_digest: str
    authority_ref: str
    principal_ref: str
    admission_ref: str
    nonce_claim_ref: str
    policy_revision: str
    expires_at: datetime


@dataclass(frozen=True)
class PublishedFixture:
    output_name: str
    receipt_name: str
    receipt_bytes: bytes
    receipt_sha256: str
    output_sha256: str
    reconciled_existing: bool


def _read(namespace, name, maximum):
    namespace.check()
    try:
        fd = os.open(name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK, dir_fd=namespace.directory_fd)
    except FileNotFoundError:
        return None
    except OSError:
        raise VerificationRefused("protected_object_unavailable_or_unsafe") from None
    try:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_size<=maximum and before.st_nlink>=1,
                "unsafe_or_oversized_protected_object")
        with os.fdopen(fd,"rb",closefd=False) as stream:
            raw = stream.read(maximum+1)
        after = os.fstat(fd)
        require(len(raw)==before.st_size and (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns)==(
            after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns), "unstable_protected_object")
        namespace.check()
        return raw
    finally:
        os.close(fd)


def _install_once(namespace, name, raw):
    """Conditional link; never replace final output/receipt or unknown temp."""
    namespace.check()
    temporary = '.pending-'+uuid.uuid4().hex
    owned = False
    try:
        fd = os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,
                     dir_fd=namespace.directory_fd)
        owned = True
        with os.fdopen(fd,'wb') as stream:
            stream.write(raw); stream.flush(); os.fsync(stream.fileno())
        namespace.check()
        try:
            os.link(temporary,name,src_dir_fd=namespace.directory_fd,dst_dir_fd=namespace.directory_fd,
                    follow_symlinks=False)
            created = True
        except FileExistsError:
            created = False
        os.unlink(temporary,dir_fd=namespace.directory_fd)
        owned = False
        os.fsync(namespace.directory_fd)
        return created
    except OSError as error:
        raise PublicationUnknown("conditional publication/durability unknown; retain exact final objects") from error
    finally:
        if owned:
            # This exact invocation's temp only; never final output/receipt or
            # another interrupted original's partial package.
            try: os.unlink(temporary,dir_fd=namespace.directory_fd)
            except FileNotFoundError: pass


class FixturePublisher:
    def __init__(self, *, outputs, receipts, expected_bytes, expected_sha256,
                 current_admission, clock, remaining_budget):
        if not isinstance(outputs,ProtectedNamespace) or not isinstance(receipts,ProtectedNamespace):
            raise VerificationRefused("independent_protected_namespaces_required")
        outputs.check(); receipts.check()
        require((outputs.device,outputs.inode)!=(receipts.device,receipts.inode),"receipt_store_separate_from_outputs")
        require(callable(current_admission) and callable(clock) and callable(remaining_budget), "host_admission_clock_budget_required")
        self.outputs,self.receipts = outputs,receipts
        self.expected_bytes,self.expected_sha256 = expected_bytes,expected_sha256
        self.admission,self.clock,self.budget = current_admission,clock,remaining_budget

    def _admit(self, binding, opaque_context, phase):
        require(type(opaque_context) is bytes and 0<len(opaque_context)<=65536,"opaque_admission_context_required")
        try:
            budget = self.budget()
            now = self.clock()
        except Exception:
            raise VerificationRefused("host_budget_or_clock_unavailable") from None
        require(type(budget) in (int,float) and 0<budget<=1800,"original_remaining_budget_required")
        require(isinstance(now,datetime) and now.utcoffset() is not None,"host_clock_required")
        try:
            facts = self.admission(binding,opaque_context,phase,now)
        except Exception:
            raise VerificationRefused("current_admission_dependency_refused") from None
        require(isinstance(facts,CurrentAdmission) and facts.company_id==binding.company_id
                and facts.snapshot_id==binding.snapshot_id and facts.binding_digest==binding.digest(),"current_admission_binding")
        for value in (facts.authority_ref,facts.principal_ref,facts.admission_ref,
                      facts.nonce_claim_ref,facts.policy_revision):
            require(type(value) is str and 0<len(value)<=256,"admission_fact_required")
        try:
            finished = self.clock()
        except Exception:
            raise VerificationRefused("host_clock_unavailable") from None
        require(isinstance(facts.expires_at,datetime) and facts.expires_at.utcoffset() is not None
                and isinstance(finished,datetime) and finished.utcoffset() is not None
                and now<=finished<facts.expires_at,"current_admission_expired")
        return facts

    def publish(self, package_bytes, *, opaque_context):
        """Idempotent exact-snapshot commit; no partial output is called complete.

        The injected admission must substantively bind current caller/company,
        approved intent and SAME-PG nonce claim, not accept asserted fact strings.
        A new nonce cannot replace the immutable output of an existing snapshot.
        Root keeps custody of any output committed without a qualified receipt.
        """
        # No publication/disclosure from parsing alone. This pure read verifies
        # already supplied bytes; current admission precedes namespace access.
        verified = verify_candidate(package_bytes,self.expected_bytes,self.expected_sha256)
        binding = PublicationBinding(verified.company_id,verified.snapshot_id,verified.output_sha256,
            verified.manifest_sha256,verified.inventory_sha256,verified.expectations_sha256,
            verified.product_artifact_sha256,verified.approved_scope_ref)
        self._admit(binding,opaque_context,'before_namespace_access')
        key = sha(canonical({"company_id":binding.company_id,"snapshot_id":binding.snapshot_id,"format":FORMAT}))
        output_name,receipt_name = key+'.zip',key+'.json'
        prior = _read(self.receipts,receipt_name,1024*1024)
        stored_output = _read(self.outputs,output_name,256*1024**2)
        if prior is not None:
            require(stored_output is not None,"protected_receipt_without_actual_output")
            # This SHA comes from Root's protected receipt-store capability,
            # NOT an attacker-selected receipt/package/PG/get-receipt channel.
            verify_published(stored_output,prior,sha(prior),self.expected_bytes,self.expected_sha256)
            require(sha(stored_output)==binding.output_sha256,"snapshot_output_conflict")
            self._admit(binding,opaque_context,'before_existing_result_return')
            return PublishedFixture(output_name,receipt_name,prior,sha(prior),sha(stored_output),True)
        self._admit(binding,opaque_context,'before_output_commit')
        created = _install_once(self.outputs,output_name,package_bytes)
        stored_output = _read(self.outputs,output_name,256*1024**2)
        require(stored_output==package_bytes,"immutable_snapshot_output_conflict")
        actual = verify_candidate(stored_output,self.expected_bytes,self.expected_sha256)
        facts = self._admit(binding,opaque_context,'before_receipt_commit')
        receipt = canonical({"schema":"zeoerp-unsigned-fixture-publication/v1","state":"published_frozen",
            "fixture_only":True,"publication_revision":1,"company_id":binding.company_id,"snapshot_id":binding.snapshot_id,
            "format_version":FORMAT,"output_sha256":actual.output_sha256,"output_byte_count":str(actual.output_bytes),
            "manifest_sha256":actual.manifest_sha256,"inventory_sha256":actual.inventory_sha256,
            "expectations_sha256":actual.expectations_sha256,"approved_scope_ref":actual.approved_scope_ref,
            "independent_fixture_ref":actual.independent_fixture_ref,"artifact_sha256":actual.product_artifact_sha256,
            "authority_ref":facts.authority_ref,"principal_ref":facts.principal_ref,"admission_ref":facts.admission_ref,
            "nonce_claim_ref":facts.nonce_claim_ref,"policy_revision":facts.policy_revision,
            "limits":["unsigned independently controlled synthetic fixture receipt; no production signature/identity claim",
                      "frozen export scope only; no statutory completeness, accounting/tax correctness or accountant approval"]})
        _install_once(self.receipts,receipt_name,receipt)
        committed = _read(self.receipts,receipt_name,1024*1024)
        # A competing exact same snapshot may retain the first admission's
        # immutable receipt; validate content, do not overwrite its attribution.
        verify_published(stored_output,committed,sha(committed),self.expected_bytes,self.expected_sha256)
        self._admit(binding,opaque_context,'before_success_return')
        return PublishedFixture(output_name,receipt_name,committed,sha(committed),sha(stored_output),not created)
