"""Host capability receiving checks with an explicitly synthetic owner issuer."""
from dataclasses import replace
import unittest

from zeoerp.admin_authority import (OperatorAdminAuthority, CustomerAndAdminAuthority,
                                    AdminCapabilityGrant, CLASS_DAY_END_EPOCH)
from zeoerp.ordering import Refused
from zeoerp.ports import RequestContext
from zeoerp.producer_authority import ProducerAuthority
from test_producer_authority import ResolverFixture, claim, SELECTOR, NOW, MAP

LAUNCHER = "sha256:" + "a" * 64


class OpaqueCapability:
    __slots__ = ()
    def __repr__(self):
        return "<synthetic host capability>"


class IssuerFixture:
    """Identity check is the owner issuer's job, never metadata validation."""
    def __init__(self):
        self.original = OpaqueCapability()
        self.revoked = False
        self.calls = 0
        self.metadata = dict(launcher_identity=LAUNCHER, company_id="demo", action="fulfill_order",
                             run_id="synthetic-run", expires_at_epoch=float(NOW+60))

    def verify_admin_capability(self, capability, **bindings):
        self.calls += 1
        if type(capability) is not OpaqueCapability or capability is not self.original or self.revoked:
            raise PermissionError("PRIVATE_ISSUER_DETAILS")
        if any(bindings[key] != self.metadata[key] for key in
               ("launcher_identity", "company_id", "action", "run_id")):
            raise PermissionError("OWNER_BINDINGS_CHANGED")
        if bindings["now_epoch"] >= self.metadata["expires_at_epoch"]:
            raise PermissionError("EXPIRED")
        return self.metadata


class AdminChecks(unittest.TestCase):
    def setUp(self):
        self.now = NOW
        self.issuer = IssuerFixture()
        self.options = dict(capability_type=OpaqueCapability, verifier=self.issuer,
            launcher_identity=LAUNCHER, company_id="demo", run_id="synthetic-run",
            not_after_epoch=NOW+120, clock=lambda:self.now)
        self.admin = OperatorAdminAuthority(**self.options)
        resolver = ResolverFixture()
        resolver.rows[SELECTOR] = claim()
        self.customer = ProducerAuthority(company_id="demo",run_id="synthetic-run",
            fixture_map_sha256=MAP,not_after_epoch=NOW+120,resolver=resolver,clock=lambda:self.now)
        self.composite = CustomerAndAdminAuthority(customer=self.customer,admin=self.admin)

    def context(self):
        return self.admin.admin_context_for(self.issuer.original,"bounded-poll")

    def test_original_capability_reverified_for_every_admin_grant(self):
        context = self.context()
        for _ in range(3):
            grant = self.composite.authorize(context,"fulfill_order")
            self.assertEqual((grant.company_id,grant.customer.channel,grant.role),("demo","admin","admin"))
            self.assertIsNone(grant.approval)
        self.assertEqual(self.issuer.calls,4)
        self.assertNotIn("synthetic host capability",repr(context))

    def test_clone_string_mapping_metadata_and_subclass_are_not_credentials(self):
        class Subclass(OpaqueCapability):
            pass
        for value in (OpaqueCapability(),Subclass(),"admin",SELECTOR,{"role":"admin"},
                      AdminCapabilityGrant.model_validate(self.issuer.metadata),None):
            with self.subTest(kind=type(value).__name__), self.assertRaisesRegex(Refused,"^ADMIN_CAPABILITY_REQUIRED$"):
                self.admin.admin_context_for(value,"poll")

    def test_revocation_is_checked_after_context_creation(self):
        context = self.context()
        self.issuer.revoked = True
        with self.assertRaises(Refused):
            self.composite.authorize(context,"fulfill_order")

    def test_wrong_configured_launcher_company_run_and_action_refuse(self):
        # A dishonest/mistaken verifier result must fail independently of issuer checks.
        outer = self
        class ReturningVerifier:
            def verify_admin_capability(self,*args,**kwargs):
                return outer.issuer.metadata
        admin = OperatorAdminAuthority(**{**self.options,"verifier":ReturningVerifier()})
        for changes in ({"launcher_identity":"sha256:"+"b"*64},{"company_id":"other"},
                        {"run_id":"other"},{"action":"list_products"},{"role":"admin"}):
            self.issuer.metadata = {**IssuerFixture().metadata,**changes}
            with self.subTest(changes=list(changes)), self.assertRaises(Refused):
                admin.admin_context_for(self.issuer.original,"poll")

    def test_expiry_at_boundary_and_after_context_and_beyond_run_refuse(self):
        context = self.context()
        self.now = NOW+60
        with self.assertRaises(Refused):
            self.admin.authorize(context,"fulfill_order")
        self.now = NOW
        for value in (NOW+121,float("inf"),float("nan"),True):
            self.issuer.metadata["expires_at_epoch"] = value
            with self.subTest(kind=type(value).__name__),self.assertRaises(Refused):
                self.context()
        with self.assertRaises(ValueError):
            OperatorAdminAuthority(**{**self.options,"not_after_epoch":CLASS_DAY_END_EPOCH+1})

    def test_changed_expiry_metadata_cannot_upgrade_existing_context(self):
        context = self.context()
        self.issuer.metadata["expires_at_epoch"] += 1
        with self.assertRaises(Refused):
            self.admin.authorize(context,"fulfill_order")

    def test_resolution_latency_and_invalid_clock_fail_closed(self):
        outer = self
        class SlowVerifier:
            def verify_admin_capability(self,*args,**kwargs):
                value = outer.issuer.verify_admin_capability(*args,**kwargs)
                outer.now = NOW+61
                return value
        admin = OperatorAdminAuthority(**{**self.options,"verifier":SlowVerifier()})
        with self.assertRaises(Refused):
            admin.admin_context_for(self.issuer.original,"poll")
        for clock in (True,0,-1,float("nan"),float("inf")):
            self.now = clock
            with self.subTest(kind=type(clock).__name__),self.assertRaises(Refused):
                self.context()

    def test_context_tampering_and_other_receiver_context_refuse(self):
        context = self.context()
        other = OperatorAdminAuthority(**self.options)
        for candidate in (RequestContext("demo","poll","admin"),
                          replace(context,company_id="other"),replace(context,_capability=OpaqueCapability()),
                          replace(context,principal_ref="admin"),replace(context,request_id="\nprivate"),
                          other.admin_context_for(self.issuer.original,"poll")):
            with self.subTest(kind=type(candidate).__name__),self.assertRaises(Refused):
                self.admin.authorize(candidate,"fulfill_order")

    def test_composite_dispatches_private_types_without_cross_privilege_or_fallback(self):
        customer_context = self.customer.context_for(SELECTOR,"list_products",{})
        self.assertEqual(self.composite.authorize(customer_context,"list_products").role,"customer")
        for context,action in ((customer_context,"fulfill_order"),(self.context(),"list_products"),
                               (RequestContext("demo","poll","host-local-admin"),"fulfill_order"),
                               (self.context(),"unknown")):
            with self.subTest(action=action),self.assertRaises(Refused):
                self.composite.authorize(context,action)

    def test_invalid_request_ids_and_composite_binding_refuse(self):
        for request in ("",None,"x"*129,"private\ntext"):
            with self.assertRaises(Refused):
                self.admin.admin_context_for(self.issuer.original,request)
        other = OperatorAdminAuthority(**{**self.options,"run_id":"other"})
        with self.assertRaises(ValueError):
            CustomerAndAdminAuthority(customer=self.customer,admin=other)
        for changed in ({"capability_type":str},{"verifier":None},{"run_id":"bad\nrun"},
                        {"launcher_identity":"model"},{"not_after_epoch":True}):
            with self.subTest(changes=list(changed)),self.assertRaises((ValueError,TypeError)):
                OperatorAdminAuthority(**{**self.options,**changed})

    def test_capability_poll_confirms_once_and_revoked_poll_refuses_before_transport(self):
        from test_hosted import HostedComposition
        fixture = HostedComposition()
        fixture.setUp()
        try:
            fixture.prepare()
            fixture.service.engine.authority = self.composite
            context = self.context()
            result = fixture.service.poll_once(context)
            self.assertTrue(all(row["state"] == "confirmed" for rows in result.values() for row in rows))
            fixture.service.poll_once(context)
            self.assertEqual(len([r for r in fixture.calls if r.operation_id=="telegram.message.send"]),1)
            self.assertEqual(fixture.values.tables["Orders"][1][2],"fulfilled")
            count = len(fixture.calls)
            self.issuer.revoked = True
            with self.assertRaises(Refused):
                fixture.service.poll_once(context)
            self.assertEqual(len(fixture.calls),count)
        finally:
            fixture.tearDown()


if __name__ == "__main__":
    unittest.main()
