"""Bounded admin Status poll and durable, at-most-once shipping dispatch.

Provider calls occur after claim commit, outside transactions. Uncertain sends
are held forever for reconciliation; a crash cannot justify a second send.
"""
from collections import Counter
import re
from typing import Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .ordering import Refused, _digest, _json
from .sheets import SheetsBackend


class Notice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    key: str = Field(pattern=r"^shipping_[0-9a-f]{64}$")
    order_id: str = Field(pattern=r"^ord_[0-9a-f]{24}$")
    to: str = Field(pattern=r"^whatsapp:\+[1-9][0-9]{6,14}$")


class NoticeResult(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    status: Literal["confirmed", "held"]
    receipt: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


    @model_validator(mode="after")
    def confirmed_receipt(self):
        if self.status == "confirmed" and self.receipt is None:
            raise ValueError("CONFIRMATION_RECEIPT_REQUIRED")
        return self


class NoticePort(Protocol):
    def send(self, notice: Notice) -> NoticeResult: ...


class Template(BaseModel):
    """Explicit operator-approved sandbox template; never discovered from env.

    Variables are fixed approved text, except the optional named order variable.
    Template approval, sandbox join and allowlists remain operator prerequisites.
    """
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    content_sid: str = Field(pattern=r"^HX[0-9a-f]{32}$")
    variables: dict[str, str] = Field(default_factory=dict)
    order_variable: str | None = None

    @field_validator("variables")
    @classmethod
    def bounded(cls, value):
        if len(value) > 10 or any(not re.fullmatch(r"[A-Za-z0-9_]{1,40}", k)
                                  or len(v) > 200 for k, v in value.items()):
            raise ValueError("INVALID_TEMPLATE_VARIABLES")
        return value

    @field_validator("order_variable")
    @classmethod
    def variable_name(cls, value):
        if value is not None and not re.fullmatch(r"[A-Za-z0-9_]{1,40}", value):
            raise ValueError("INVALID_TEMPLATE_VARIABLE")
        return value


class BrokerWhatsAppNotices:
    """Actual HostedConnectionClient request shape; template-only in all windows."""
    def __init__(self, client, request_factory, *, connection_id, expect, template: Template):
        if not connection_id or expect is None or not isinstance(template, Template):
            raise ValueError("BOUND_NOTICE_CONNECTION_REQUIRED")
        self.client, self.request_factory = client, request_factory
        self.connection_id, self.expect = connection_id, expect
        # Copy mutable variables; callers cannot mutate the configured template.
        self.template = Template.model_validate(template.model_dump())
        if (self.template.order_variable is not None and
                self.template.order_variable not in self.template.variables and
                len(self.template.variables) == 10):
            raise ValueError("INVALID_TEMPLATE_VARIABLES")

    def send(self, notice):
        notice = Notice.model_validate(notice)
        variables = dict(self.template.variables)
        if self.template.order_variable is not None:
            variables[self.template.order_variable] = notice.order_id
        request = self.request_factory(connection_id=self.connection_id,
            operation_id="twilio.whatsapp_send_template",
            arguments={"to": notice.to, "content_sid": self.template.content_sid,
                       "variables": variables}, idempotency_key=notice.key, expect=self.expect)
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
    def __init__(self, backend: SheetsBackend, channel: NoticePort):
        self.backend, self.channel = backend, channel

    def poll(self, engine, admin_context):
        """One bounded poll. Inject an independently authenticated admin context.

        The sheet supplies only Status; routing and owned order fields come from
        the journal. A duplicate, stale or edited row cannot dispatch a notice.
        A confirmed order transitions to fulfilled atomically with its claim.
        """
        if engine.company != self.backend.company_id:
            raise Refused("WRONG_COMPANY_BACKEND")
        _, grant = engine._grant(admin_context, "fulfill_order")
        if grant.role != "admin":
            raise Refused("ADMIN_REQUIRED")
        rows = self.backend._fetch_table("Orders")
        counts = Counter(str(row[0]) for row in rows[1:] if row)
        results = []
        for raw in rows[1:]:
            if not raw or len(raw) != 11 or str(raw[10]).strip().lower() != "shipped":
                continue
            identifier = str(raw[0])
            if counts[identifier] != 1:
                results.append({"order_id": identifier, "state": "held", "reason": "DUPLICATE_BUSINESS_ID"})
                continue
            key = "shipping_" + _digest([engine.company, identifier, "shipped"])
            with engine._transaction():
                engine.db.execute("""CREATE TABLE IF NOT EXISTS shipping_notices(
                    id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE,
                    state TEXT NOT NULL, receipt TEXT)""")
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
                if customer is None or customer["channel"] != "whatsapp":
                    results.append({"order_id": identifier, "state": "held", "reason": "WHATSAPP_CUSTOMER_REQUIRED"})
                    continue
                try:
                    notice = Notice(key=key, order_id=identifier, to=customer["user_id"])
                except ValueError:
                    results.append({"order_id": identifier, "state": "held", "reason": "INVALID_RECIPIENT"})
                    continue
                engine.db.execute("UPDATE core_orders SET state='fulfilled',version=version+1 WHERE id=?", (identifier,))
                engine.db.execute("INSERT INTO shipping_notices VALUES(?,?,'held',NULL)", (key, identifier))
            # A crash from this point onward leaves a durable held claim.
            try:
                outcome = NoticeResult.model_validate(self.channel.send(notice))
            except Exception:
                outcome = NoticeResult(status="held")
            with engine._transaction():
                engine.db.execute("UPDATE shipping_notices SET state=?,receipt=? WHERE id=?",
                                  (outcome.status, outcome.receipt, key))
            results.append({"order_id": identifier, "state": outcome.status})
        return results
