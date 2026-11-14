"""Single-writer ordering with durable replay and an explicit effect outbox.

No provider SDK, credential, Rasa, or Mantle import belongs in this module.
StockTotal is demo cumulative capacity: fulfilled units remain consumed.
"""

from contextlib import contextmanager
import hashlib
import json
import re
import sqlite3
import threading
import time
from typing import Callable

from .ports import InboundMessage, InboundPort, NotifierPort, Product, SheetPort, TrustedContext
from .prompts import confirmation_prompt


class Refused(ValueError):
    """Sanitized stable refusal; never retain request data in the message."""


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _digest(value):
    return hashlib.sha256(_json(value).encode()).hexdigest()


def _masked(sender):
    return "***" + sender[-4:]


class Ordering:
    def __init__(
        self,
        company_id: str,
        sheets: SheetPort,
        notifier: NotifierPort,
        inbound: InboundPort,
        sandbox_number: str,
        allowed_senders: frozenset[str],
        database: str = ":memory:",
        *,
        clock: Callable[[], float] = time.time,
    ):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", company_id):
            raise Refused("INVALID_COMPANY")
        self.company = company_id
        self.sheets = sheets
        self.notifier = notifier
        self.inbound = inbound
        self.sandbox_number = sandbox_number
        if not allowed_senders:
            raise Refused("NO_DEMO_CUSTOMERS_ADMITTED")
        self.allowed_senders = allowed_senders
        self.clock = clock
        self.lock = threading.RLock()
        self.db = sqlite3.connect(database, isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.execute("PRAGMA busy_timeout=1000")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS metadata(company TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS orders(
              id TEXT PRIMARY KEY, customer TEXT NOT NULL, sender TEXT NOT NULL,
              state TEXT NOT NULL, version INTEGER NOT NULL, lines TEXT NOT NULL,
              currency TEXT NOT NULL, scale INTEGER NOT NULL, total INTEGER NOT NULL,
              expires REAL NOT NULL, prompt TEXT NOT NULL, handoff INTEGER NOT NULL DEFAULT 0,
              prompt_receipt TEXT, prompt_sent REAL);
            CREATE TABLE IF NOT EXISTS operations(
              sid TEXT PRIMARY KEY, customer TEXT NOT NULL, kind TEXT NOT NULL,
              digest TEXT NOT NULL, result TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox(
              id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
              state TEXT NOT NULL, receipt TEXT, depends_on TEXT);
        """)
        with self._transaction():
            rows = self.db.execute("SELECT company FROM metadata").fetchall()
            if not rows:
                self.db.execute("INSERT INTO metadata VALUES(?)", (company_id,))
            elif len(rows) != 1 or rows[0]["company"] != company_id:
                raise Refused("WRONG_COMPANY_STORE")

    def close(self):
        with self.lock:
            self.db.close()

    @contextmanager
    def _transaction(self):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                yield
            except BaseException:
                self.db.execute("ROLLBACK")
                raise
            else:
                self.db.execute("COMMIT")

    def _bound_context(self, context):
        now = self.clock()
        if (
            not isinstance(context, TrustedContext)
            or context.company_id != self.company
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", context.message_sid)
            or not context.issued_at <= now < context.deadline
            or context.deadline - context.issued_at > 60
        ):
            raise Refused("INVALID_TRUSTED_CONTEXT")
        try:
            message = self.inbound.lookup(context.message_sid)
        except Exception:
            raise Refused("INBOUND_VERIFICATION_UNAVAILABLE") from None
        if (not isinstance(message, InboundMessage)
                or message.company_id != self.company
                or message.message_sid != context.message_sid
                or not re.fullmatch(r"whatsapp:\+[1-9][0-9]{7,14}", message.sender)
                or message.sender not in self.allowed_senders
                or message.recipient != self.sandbox_number):
            raise Refused("INBOUND_BINDING_MISMATCH")
        return "cus_" + _digest([self.company, message.sender])[:24], message

    def _customer(self, context):
        return self._bound_context(context)[0]

    def _catalog(self):
        products = self.sheets.products()
        result = {}
        for p in products:
            if (
                not isinstance(p, Product)
                or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", p.product_id)
                or p.product_id in result
                or type(p.price_minor) is not int or not 0 <= p.price_minor <= 10 ** 12
                or type(p.stock_total) is not int or not 0 <= p.stock_total <= 10 ** 9
                or type(p.scale) is not int or not 0 <= p.scale <= 4
                or not re.fullmatch(r"[A-Z]{3}", p.currency)
                or type(p.active) is not bool
            ):
                raise Refused("INVALID_CATALOG")
            result[p.product_id] = p
        return result

    def _available(self, product):
        used = 0
        for row in self.db.execute("SELECT lines FROM orders WHERE state IN ('confirmed','fulfilled')"):
            used += sum(x["quantity"] for x in json.loads(row["lines"]) if x["product_id"] == product.product_id)
        available = product.stock_total - used
        if available < 0:
            raise Refused("STOCK_RECONCILIATION_REQUIRED")
        return available

    def list_products(self):
        with self._transaction():
            return [
                {"product_id": p.product_id, "name": p.name, "currency": p.currency,
                 "price_minor": p.price_minor, "scale": p.scale,
                 "available": max(0, self._available(p))}
                for p in self._catalog().values() if p.active
            ]

    def _view(self, row):
        return {
            "order_id": row["id"], "state": row["state"], "version": row["version"],
            "lines": json.loads(row["lines"]), "currency": row["currency"],
            "scale": row["scale"], "total_minor": row["total"],
            "customer_display": _masked(row["sender"]), "prompt_event_id": row["prompt"],
            "handoff_requested": bool(row["handoff"]),
            "quote_id": "quote_" + _digest([row["id"], row["lines"]])[:24],
            "expires_at_epoch": row["expires"],
        }

    def _order(self, order_id, customer):
        row = self.db.execute("SELECT * FROM orders WHERE id=? AND customer=?", (order_id, customer)).fetchone()
        if row is None:
            raise Refused("NOT_FOUND")
        return row

    def _queue(self, event_id, kind, payload, depends_on=None):
        self.db.execute("INSERT INTO outbox VALUES(?,?,?,'pending',NULL,?)", (event_id, kind, _json(payload), depends_on))

    def _project(self, row):
        event = "sheet:" + row["id"] + ":" + str(row["version"])
        self._queue(event, "sheet", self._view(row))
        return event

    def _mutation(self, context, kind, payload, apply):
        customer, message = self._bound_context(context)
        if context.discriminator != kind:
            raise Refused("CONTEXT_OPERATION_MISMATCH")
        fingerprint = _digest([kind, payload])
        with self._transaction():
            old = self.db.execute("SELECT * FROM operations WHERE sid=?", (context.message_sid,)).fetchone()
            if old:
                if old["customer"] != customer or old["kind"] != kind or old["digest"] != fingerprint:
                    raise Refused("CONFLICTING_REPLAY")
                return json.loads(old["result"])
            if not 0 <= self.clock() - message.sent_at <= 300:
                raise Refused("STALE_INBOUND")
            result = apply(customer, message)
            result["operation_id"] = "op_" + _digest([self.company, context.message_sid])[:24]
            result["projection"] = "pending"
            self.db.execute("INSERT INTO operations VALUES(?,?,?,?,?)",
                            (context.message_sid, customer, kind, fingerprint, _json(result)))
            return result

    def create_draft_order(self, context, lines):
        if not isinstance(lines, list) or not 1 <= len(lines) <= 25:
            raise Refused("INVALID_LINES")
        normalized = []
        for x in lines:
            if (not isinstance(x, dict) or set(x) != {"product_id", "quantity"}
                    or type(x["quantity"]) is not int or not 1 <= x["quantity"] <= 1000
                    or type(x["product_id"]) is not str):
                raise Refused("INVALID_LINES")
            normalized.append(dict(x))
        normalized.sort(key=lambda x: x["product_id"])
        if len({x["product_id"] for x in normalized}) != len(normalized):
            raise Refused("DUPLICATE_PRODUCT")

        def apply(customer, message):
            catalog = self._catalog()
            selected = []
            for x in normalized:
                p = catalog.get(x["product_id"])
                if p is None or not p.active:
                    raise Refused("PRODUCT_UNAVAILABLE")
                selected.append({**x, "unit_price_minor": p.price_minor, "currency": p.currency, "scale": p.scale})
            if len({(x["currency"], x["scale"]) for x in selected}) != 1:
                raise Refused("MIXED_CURRENCY_ORDER")
            order_id = "ord_" + _digest([self.company, context.message_sid])[:24]
            prompt = "prompt_" + _digest([order_id, 1])[:24]
            self.db.execute("""INSERT INTO orders
                            (id,customer,sender,state,version,lines,currency,scale,total,expires,prompt,handoff)
                            VALUES(?,?,?,'draft',1,?,?,?,?,?,?,0)""",
                            (order_id, customer, message.sender, _json(selected), selected[0]["currency"],
                             selected[0]["scale"], sum(x["quantity"] * x["unit_price_minor"] for x in selected),
                             self.clock() + 600, prompt))
            row = self._order(order_id, customer)
            projection = self._project(row)
            try:
                body = confirmation_prompt(order_id, 1, selected, row["currency"], row["scale"], row["total"], prompt)
            except ValueError:
                raise Refused("PROMPT_TOO_LONG") from None
            self._queue(prompt, "notification", {"kind": "confirmation_prompt", "audience": "customer",
                                                "order_id": order_id, "draft_version": 1,
                                                "recipient": message.sender,
                                                "body": body,
                                                "currency": row["currency"], "total_minor": row["total"],
                                                "scale": row["scale"]}, projection)
            return self._view(row)

        return self._mutation(context, "create_draft_order", normalized, apply)

    def confirm_order(self, context, order_id, draft_version):
        def apply(customer, message):
            row = self._order(order_id, customer)
            if type(draft_version) is not int or row["state"] != "draft" or row["version"] != draft_version:
                raise Refused("STALE_DRAFT")
            if self.clock() >= row["expires"]:
                raise Refused("DRAFT_EXPIRED")
            c = context.confirmation
            if (c is None or c.order_id != order_id or c.draft_version != draft_version
                    or c.prompt_event_id != row["prompt"] or not row["prompt_receipt"]
                    or c.prompt_send_receipt != row["prompt_receipt"] or row["prompt_sent"] is None
                    or c.explicit_reply not in ("yes", "confirm")):
                raise Refused("EXPLICIT_CONFIRMATION_REQUIRED")
            reply = message.body.strip().casefold()
            if reply not in ("yes", "confirm") or reply != c.explicit_reply:
                raise Refused("EXPLICIT_CONFIRMATION_REQUIRED")
            try:
                first = self.inbound.first_after(message.sender, self.sandbox_number, row["prompt_sent"])
            except Exception:
                raise Refused("INBOUND_HISTORY_UNPROVEN") from None
            if (first is None or first.message_sid != message.message_sid
                    or first.sender != message.sender or first.recipient != self.sandbox_number
                    or first.company_id != self.company or first.sent_at <= row["prompt_sent"]):
                raise Refused("FIRST_REPLY_REQUIRED")
            catalog = self._catalog()
            for line in json.loads(row["lines"]):
                p = catalog.get(line["product_id"])
                if (p is None or not p.active or p.price_minor != line["unit_price_minor"]
                        or p.currency != line["currency"] or p.scale != line["scale"]):
                    raise Refused("REQUOTE_REQUIRED")
                if self._available(p) < line["quantity"]:
                    raise Refused("INSUFFICIENT_STOCK")
            self.db.execute("UPDATE orders SET state='confirmed', version=version+1 WHERE id=?", (order_id,))
            row = self._order(order_id, customer)
            projection = self._project(row)
            self._queue("admin:" + order_id + ":2", "notification",
                        {"kind": "new_confirmed_order", "order_id": order_id, "audience": "admin"}, projection)
            return self._view(row)
        return self._mutation(context, "confirm_order", {"order_id": order_id, "version": draft_version}, apply)

    def cancel_order(self, context, order_id, expected_version):
        def apply(customer, _message):
            row = self._order(order_id, customer)
            if type(expected_version) is not int or row["version"] != expected_version or row["state"] not in ("draft", "confirmed"):
                raise Refused("INVALID_TRANSITION")
            self.db.execute("UPDATE orders SET state='cancelled', version=version+1 WHERE id=?", (order_id,))
            row = self._order(order_id, customer)
            self._project(row)
            return self._view(row)
        return self._mutation(context, "cancel_order", {"order_id": order_id, "version": expected_version}, apply)

    def order_status(self, context, order_id):
        customer = self._customer(context)
        with self._transaction():
            return self._view(self._order(order_id, customer))

    def my_orders(self, context):
        customer = self._customer(context)
        with self._transaction():
            return [self._view(x) for x in self.db.execute("SELECT * FROM orders WHERE customer=? ORDER BY id", (customer,))]

    def check_stock(self, lines):
        if not isinstance(lines, list) or not 1 <= len(lines) <= 25:
            raise Refused("INVALID_LINES")
        with self._transaction():
            catalog = self._catalog()
            result = []
            for line in lines:
                if (not isinstance(line, dict) or set(line) != {"product_id", "quantity"}
                        or type(line["quantity"]) is not int or not 1 <= line["quantity"] <= 1000
                        or type(line["product_id"]) is not str):
                    raise Refused("INVALID_LINES")
                product = catalog.get(line["product_id"])
                if product is None or not product.active:
                    raise Refused("PRODUCT_UNAVAILABLE")
                available = self._available(product)
                result.append({**line, "available": available, "sufficient": available >= line["quantity"]})
            return result

    def request_human_handoff(self, context, order_id=None, reason="customer_request"):
        if reason not in ("customer_request", "order_exception", "delivery_question"):
            raise Refused("INVALID_ARGUMENT")

        def apply(customer, _message):
            if order_id is not None:
                row = self._order(order_id, customer)
                self.db.execute("UPDATE orders SET handoff=1,version=version+1 WHERE id=?", (order_id,))
                row = self._order(order_id, customer)
                projection = self._project(row)
            else:
                projection = None
            handoff_id = "handoff_" + _digest([self.company, context.message_sid])[:24]
            event = "handoff:" + handoff_id
            self._queue(event, "notification", {"kind": "human_handoff", "audience": "admin",
                                               "handoff_id": handoff_id, "order_id": order_id,
                                               "reason": reason}, projection)
            return {"handoff_id": handoff_id, "order_id": order_id, "state": "requested",
                    "admin_notification_event": event}
        return self._mutation(context, "request_human_handoff", {"order_id": order_id, "reason": reason}, apply)

    def original_operation_id(self, context, tool_name, canonical_payload):
        """Private owner recovery seam, never registered as a model tool.

        The admitted bridge supplies the original SID and the same normalized
        domain payload used by _mutation. This lookup verifies the Broker
        customer binding, reads only, and never queues or dispatches effects.
        Missing or mismatched originals remain held at the transport boundary.
        """
        customer = self._customer(context)
        if context.discriminator != tool_name:
            raise Refused("CONTEXT_OPERATION_MISMATCH")
        fingerprint = _digest([tool_name, canonical_payload])
        with self._transaction():
            row = self.db.execute("SELECT * FROM operations WHERE sid=?",
                                  (context.message_sid,)).fetchone()
            if (row is None or row["customer"] != customer
                    or row["kind"] != tool_name or row["digest"] != fingerprint):
                raise Refused("NOT_FOUND")
            return json.loads(row["result"])["operation_id"]

    def operation_status(self, context, operation_id):
        customer = self._customer(context)
        with self._transaction():
            for row in self.db.execute("SELECT result,kind FROM operations WHERE customer=?", (customer,)):
                result = json.loads(row["result"])
                if result["operation_id"] == operation_id:
                    return {"target_operation_id": operation_id, "tool_name": row["kind"], "result": result}
        raise Refused("NOT_FOUND")

    def observe_admin_status(self, order_id, status, *, expected_immutable_digest):
        """Internal poller entry, never a customer tool or arbitrary row writer.

        The owning SheetPort must read from the pinned admin Status range.
        Metadata or a string claiming admin role cannot call this through MCP.
        """
        if status not in ("shipped", "fulfilled", "cancelled"):
            raise Refused("INVALID_ADMIN_STATUS")
        target = "fulfilled" if status in ("shipped", "fulfilled") else "cancelled"
        with self._transaction():
            row = self.db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            if row is None:
                raise Refused("NOT_FOUND")
            immutable = {k: row[k] for k in ("id", "customer", "sender", "lines", "currency", "scale", "total")}
            if _digest(immutable) != expected_immutable_digest:
                raise Refused("ADMIN_ROW_TAMPERED")
            if row["state"] == target:
                return self._view(row)
            if row["state"] != "confirmed":
                raise Refused("INVALID_TRANSITION")
            self.db.execute("UPDATE orders SET state=?,version=version+1 WHERE id=?", (target, order_id))
            row = self.db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            projection = self._project(row)
            self._queue("customer:" + order_id + ":" + str(row["version"]), "notification",
                        {"kind": "order_status", "order_id": order_id,
                         "audience": "customer", "state": target}, projection)
            return self._view(row)

    def flush_outbox(self):
        """One-attempt dispatcher. Ambiguous/inflight effects are never replayed.

        Sending is outside the journal transaction; claim is committed first.
        A crash after the claim is unknown until an owning reconciliation path
        resolves it. This is not an exactly-once provider guarantee.
        """
        while True:
            with self._transaction():
                row = self.db.execute("""SELECT child.* FROM outbox child
                    LEFT JOIN outbox parent ON child.depends_on=parent.id
                    WHERE child.state='pending' AND
                    (child.depends_on IS NULL OR parent.state='confirmed')
                    ORDER BY child.rowid LIMIT 1""").fetchone()
                if row is None:
                    return
                self.db.execute("UPDATE outbox SET state='inflight' WHERE id=?", (row["id"],))
            payload = {}
            try:
                payload = json.loads(row["payload"])
                if not isinstance(payload, dict):
                    raise Refused("CORRUPT_OUTBOX")
                if row["kind"] == "sheet":
                    result = self.sheets.project_order(payload, event_key=row["id"])
                else:
                    result = self.notifier.send(payload, event_key=row["id"])
                state = result.outcome.value
                receipt = result.receipt
                if payload.get("kind") == "confirmation_prompt" and state == "confirmed":
                    if (not result.provider_sid or receipt != _digest({"message_sid": result.provider_sid})
                            or result.recipient != payload["recipient"]
                            or type(result.sent_at) not in (float, int)
                            or not 0 <= result.sent_at <= self.clock()):
                        state = "awaiting_prompt_proof"
            except Exception:
                state, receipt = "ambiguous", None
            with self._transaction():
                self.db.execute("UPDATE outbox SET state=?,receipt=? WHERE id=?", (state, receipt, row["id"]))
                if payload.get("kind") == "confirmation_prompt" and state == "confirmed":
                    self.db.execute("UPDATE orders SET prompt_receipt=?,prompt_sent=? WHERE prompt=?",
                                    (receipt, result.sent_at, row["id"]))

    def pending_effects(self):
        with self._transaction():
            return [{"event_id": x["id"], "state": x["state"]}
                    for x in self.db.execute("SELECT id,state FROM outbox WHERE state!='confirmed'")]
