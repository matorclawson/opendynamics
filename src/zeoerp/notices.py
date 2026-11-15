"""Bounded admin Status poll and durable, at-most-once shipping dispatch.

Provider calls occur after claim commit, outside transactions. Uncertain sends
are held forever for reconciliation; a crash cannot justify a second send.
"""
from collections import Counter
import re
from typing import Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, JsonValue, model_validator

from .ordering import Refused, _digest, _json
from .sheets import SheetsBackend


class Notice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    key: str = Field(pattern=r"^shipping_[0-9a-f]{64}$")
    order_id: str = Field(pattern=r"^ord_[0-9a-f]{24}$")
    recipient: str = Field(min_length=1, max_length=256)


class NoticeResult(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    status: Literal["confirmed", "held"]
    receipt: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


    @model_validator(mode="after")
    def confirmed_receipt(self):
        if self.status == "confirmed" and self.receipt is None:
            raise ValueError("CONFIRMATION_RECEIPT_REQUIRED")
        return self


class NoticeRoute(BaseModel):
    """Operator-bound channel and Broker payload. No route is inferred from data.

    The only dynamic payload placeholder is {order_id}. Recipient comes from the
    authenticated customer journal and must match this configured wire pattern.
    """
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    channel: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,31}$")
    operation: str = Field(pattern=r"^[a-z][a-z0-9_.]{1,100}$")
    recipient_field: str = Field(pattern=r"^[a-z][a-z0-9_]{0,39}$")
    recipient_pattern: str = Field(min_length=1, max_length=200)
    recipient_integer: bool = False
    arguments: dict[str, JsonValue]

    @model_validator(mode="after")
    def bounded(self):
        re.compile(self.recipient_pattern)
        if self.recipient_field in self.arguments or len(_json(self.arguments).encode()) > 7000:
            raise ValueError("INVALID_ROUTE_ARGUMENTS")
        return self

    def recipient_value(self, value):
        if type(value) is not str or not re.fullmatch(self.recipient_pattern, value):
            raise ValueError("INVALID_RECIPIENT")
        if self.recipient_integer:
            # Canonical positive private-chat ID only. Groups/opaque trackers
            # must have a separate authorized binding; never infer one here.
            if not re.fullmatch(r"[1-9][0-9]{0,15}", value) or int(value) > 10**15:
                raise ValueError("INVALID_RECIPIENT")
            return int(value)
        return value

    def payload(self, notice):
        def render(value):
            if isinstance(value, str):
                return value.replace("{order_id}", notice.order_id)
            if isinstance(value, dict):
                return {k: render(v) for k, v in value.items()}
            if isinstance(value, list):
                return [render(v) for v in value]
            return value
        return {**render(self.arguments), self.recipient_field: self.recipient_value(notice.recipient)}


class NoticePermit(BaseModel):
    """Result of the owning approved-mapping verifier, never sheet input."""
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    company_id: str
    customer_id: str
    channel: str
    user_id: str
    valid_until: int
    binding_ref: str = Field(min_length=1, max_length=200)


class NoticeAuthority(Protocol):
    def authorize_notice(self, *, company_id: str, customer_id: str, channel: str,
                         user_id: str, now: float) -> NoticePermit:
        """Verify the exact reviewed mapping and return its expiry, or refuse.

        The caller owns mapping approval/custody. No raw update, allowlist or
        principal selector alone establishes this authority. No send here.
        """
        ...


class NoticePort(Protocol):
    route: NoticeRoute
    def send(self, notice: Notice) -> NoticeResult: ...


class BrokerNotices:
    """Channel-neutral HostedConnectionClient adapter with an explicit route."""
    def __init__(self, client, request_factory, *, connection_id, expect, route: NoticeRoute):
        if not connection_id or expect is None or not isinstance(route, NoticeRoute):
            raise ValueError("BOUND_NOTICE_CONNECTION_REQUIRED")
        self.client, self.request_factory = client, request_factory
        self.connection_id, self.expect = connection_id, expect
        self.route = NoticeRoute.model_validate(route.model_dump())

    def send(self, notice):
        notice = Notice.model_validate(notice)
        request = self.request_factory(connection_id=self.connection_id,
            operation_id=self.route.operation, arguments=self.route.payload(notice),
            idempotency_key=notice.key, expect=self.expect)
        try:
            response = self.client.invoke(request)
            # CONFIRMED means provider acceptance, not delivery to the customer.
            digest = (response.receipt or {}).get("result_digest")
            if response.status == "confirmed" and re.fullmatch(r"[0-9a-f]{64}", digest or ""):
                return NoticeResult(status="confirmed", receipt=digest)
        except Exception:
            pass
        return NoticeResult(status="held")


class ShippingNoticePoller:
    def __init__(self, backend: SheetsBackend, channel: NoticePort, authority: NoticeAuthority):
        self.backend, self.channel, self.authority = backend, channel, authority

    def poll(self, engine, admin_context):
        """One bounded poll. Inject an independently authenticated admin context.

        The sheet supplies only Status; routing and owned order fields come from
        the journal. A duplicate, stale or edited row cannot dispatch a notice.
        A confirmed order transitions to fulfilled atomically with its claim.
        """
        if engine.company != self.backend.company_id:
            raise Refused("WRONG_COMPANY_BACKEND")
        admin_customer, grant = engine._grant(admin_context, "fulfill_order")
        if grant.role != "admin":
            raise Refused("ADMIN_REQUIRED")
        rows = self.backend._fetch_table("Orders")
        counts = Counter(str(row[0]) for row in rows[1:] if row)
        results = []
        for raw in rows[1:]:
            if not raw:
                continue
            identifier = str(raw[0])
            if len(raw) != 11:
                results.append({"order_id": identifier, "state": "held", "reason": "MALFORMED_ORDER_ROW"})
                continue
            if str(raw[10]).strip().lower() != "shipped":
                continue
            if counts[identifier] != 1:
                results.append({"order_id": identifier, "state": "held", "reason": "DUPLICATE_BUSINESS_ID"})
                continue
            key = "shipping_" + _digest([engine.company, identifier, "shipped"])
            # Read candidate identity, then invoke the owning verifier outside
            # any transaction. Recheck the identity inside the claim below.
            with engine._transaction():
                candidate = engine.db.execute("""SELECT c.* FROM customers c
                    JOIN core_orders o ON o.customer=c.id WHERE o.id=?""", (identifier,)).fetchone()
                candidate = dict(candidate) if candidate else None
            if candidate is None:
                results.append({"order_id": identifier, "state": "held", "reason": "CUSTOMER_BINDING_REQUIRED"})
                continue
            try:
                permit = NoticePermit.model_validate(self.authority.authorize_notice(
                    company_id=engine.company, customer_id=candidate["id"],
                    channel=candidate["channel"], user_id=candidate["user_id"], now=engine.clock()))
                if ((permit.company_id, permit.customer_id, permit.channel, permit.user_id) !=
                        (engine.company, candidate["id"], candidate["channel"], candidate["user_id"])):
                    raise ValueError("BINDING_MISMATCH")
                if engine.clock() >= permit.valid_until:
                    raise ValueError("BINDING_EXPIRED")
            except Exception:
                results.append({"order_id": identifier, "state": "held", "reason": "NOTICE_AUTHORITY_REQUIRED"})
                continue
            with engine._transaction():
                engine.db.execute("""CREATE TABLE IF NOT EXISTS shipping_notices(
                    id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE,
                    state TEXT NOT NULL, receipt TEXT, permit TEXT NOT NULL)""")
                prior = engine.db.execute("SELECT state FROM shipping_notices WHERE id=?", (key,)).fetchone()
                if prior:
                    results.append({"order_id": identifier, "state": prior["state"]})
                    continue
                row = engine.db.execute("SELECT * FROM core_orders WHERE id=?", (identifier,)).fetchone()
                if row is None or row["state"] != "confirmed":
                    results.append({"order_id": identifier, "state": "held", "reason": "ORDER_NOT_CONFIRMED"})
                    continue
                order = engine._view(row)
                expected = [order["order_id"], order["customer_id"], order["state"], order["version"],
                    order["currency"], order["scale"], order["total_minor"], _json(order["lines"]),
                    order["expires_at_epoch"], _digest(order)]
                if not self.backend._same(raw[:10], expected):
                    results.append({"order_id": identifier, "state": "held", "reason": "ORDER_ROW_MISMATCH"})
                    continue
                customer = engine.db.execute("SELECT * FROM customers WHERE id=?", (row["customer"],)).fetchone()
                if (customer is None or customer["channel"] != self.channel.route.channel or
                        (customer["id"], customer["channel"], customer["user_id"]) !=
                        (permit.customer_id, permit.channel, permit.user_id)):
                    results.append({"order_id": identifier, "state": "held", "reason": "CHANNEL_BINDING_MISMATCH"})
                    continue
                try:
                    self.channel.route.recipient_value(customer["user_id"])
                    notice = Notice(key=key, order_id=identifier, recipient=customer["user_id"])
                except ValueError:
                    results.append({"order_id": identifier, "state": "held", "reason": "INVALID_RECIPIENT"})
                    continue
                engine.db.execute("UPDATE core_orders SET state='fulfilled',version=version+1 WHERE id=?", (identifier,))
                # Same action/payload/result envelope as fulfill_order, in this
                # transaction so fulfillment evidence and claim cannot diverge.
                fulfilled = engine._view(engine.db.execute(
                    "SELECT * FROM core_orders WHERE id=?", (identifier,)).fetchone())
                fulfilled["operation_id"] = "op_" + _digest([engine.company, grant.customer.channel, key])[:24]
                engine.db.execute("INSERT INTO core_operations VALUES(?,?,?,?,?,?)",
                    (grant.customer.channel, key, admin_customer, "fulfill_order",
                     _digest(["fulfill_order", {"order_id": identifier, "version": row["version"]}]),
                     _json(fulfilled)))
                engine.db.execute("INSERT INTO shipping_notices VALUES(?,?,'held',NULL,?)",
                                  (key, identifier, permit.model_dump_json()))
            # A crash from this point onward leaves a durable held claim.
            try:
                if engine.clock() >= permit.valid_until:
                    raise ValueError("BINDING_EXPIRED_BEFORE_SEND")
                outcome = NoticeResult.model_validate(self.channel.send(notice))
            except Exception:
                outcome = NoticeResult(status="held")
            with engine._transaction():
                engine.db.execute("UPDATE shipping_notices SET state=?,receipt=? WHERE id=?",
                                  (outcome.status, outcome.receipt, key))
            results.append({"order_id": identifier, "state": outcome.status})
        return results
