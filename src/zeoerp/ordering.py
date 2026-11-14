"""Products, customer identity, and durable order/stock transitions.

One company journal; the catalog port supplies admin-maintained total capacity.
Only confirmation reserves. Fulfillment consumes capacity; cancellation releases
a reservation. No channel, provider, Rasa, MCP, or credential dependency.
"""

from contextlib import contextmanager
import hashlib
import json
import re
import sqlite3
import threading
import time

from .ports import AccessGrant, AuthorityPort, CatalogPort, CustomerIdentity, Product, RequestContext


class Refused(ValueError):
    """Stable business refusal, without customer or provider payloads."""


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _digest(value):
    return hashlib.sha256(_json(value).encode()).hexdigest()


class Ordering:
    def __init__(self, company_id: str, catalog: CatalogPort, authority: AuthorityPort,
                 database: str = ":memory:", *, clock=time.time):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", company_id):
            raise Refused("INVALID_COMPANY")
        if getattr(catalog, "company_id", company_id) != company_id:
            raise Refused("WRONG_COMPANY_CATALOG")
        self.company, self.catalog, self.authority, self.clock = company_id, catalog, authority, clock
        self.lock = threading.RLock()
        self.db = sqlite3.connect(database, isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA busy_timeout=5000")
        if self.db.execute("SELECT name FROM sqlite_master WHERE name='orders'").fetchone():
            self.db.close()
            raise Refused("LEGACY_STORE_REQUIRES_EXPLICIT_MIGRATION")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS core_metadata(company TEXT NOT NULL, version INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS customers(
                id TEXT PRIMARY KEY, channel TEXT NOT NULL, user_id TEXT NOT NULL,
                UNIQUE(channel,user_id));
            CREATE TABLE IF NOT EXISTS core_orders(
                id TEXT PRIMARY KEY, customer TEXT NOT NULL, state TEXT NOT NULL,
                version INTEGER NOT NULL, lines TEXT NOT NULL, currency TEXT NOT NULL,
                scale INTEGER NOT NULL, total INTEGER NOT NULL, expires REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS core_operations(
                channel TEXT NOT NULL, request_id TEXT NOT NULL, customer TEXT NOT NULL,
                action TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
                PRIMARY KEY(channel,request_id));
        """)
        try:
            with self._transaction():
                rows = self.db.execute("SELECT company,version FROM core_metadata").fetchall()
                if not rows:
                    self.db.execute("INSERT INTO core_metadata VALUES(?,1)", (company_id,))
                elif len(rows) != 1 or (rows[0]["company"], rows[0]["version"]) != (company_id, 1):
                    raise Refused("WRONG_COMPANY_OR_SCHEMA")
        except BaseException:
            self.db.close()
            raise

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

    def _grant(self, context, action):
        if (not isinstance(context, RequestContext) or context.company_id != self.company
                or not isinstance(context.request_id, str) or not 1 <= len(context.request_id) <= 128):
            raise Refused("INVALID_CONTEXT")
        grant = self.authority.authorize(context, action)
        if (not isinstance(grant, AccessGrant) or grant.company_id != self.company
                or not isinstance(grant.customer, CustomerIdentity)
                or not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", grant.customer.channel)
                or type(grant.customer.user_id) is not str
                or not 1 <= len(grant.customer.user_id) <= 256
                or any(ord(c) < 32 for c in grant.customer.user_id)):
            raise Refused("INVALID_AUTHORITY_GRANT")
        if grant.role not in ("customer", "admin"):
            raise Refused("INVALID_AUTHORITY_GRANT")
        if action == "fulfill_order" and grant.role != "admin":
            raise Refused("ADMIN_GRANT_REQUIRED")
        customer = "cus_" + _digest([self.company, grant.customer.channel, grant.customer.user_id])[:24]
        return customer, grant

    def _products(self):
        result = {}
        for p in self.catalog.products():
            if (not isinstance(p, Product)
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", p.product_id)
                    or p.product_id in result or type(p.name) is not str or not 1 <= len(p.name) <= 200
                    or type(p.price_minor) is not int or not 0 <= p.price_minor <= 10**12
                    or type(p.stock_total) is not int or not 0 <= p.stock_total <= 10**9
                    or type(p.scale) is not int or not 0 <= p.scale <= 4
                    or not re.fullmatch(r"[A-Z]{3}", p.currency) or type(p.active) is not bool):
                raise Refused("INVALID_CATALOG")
            result[p.product_id] = p
        return result

    def _stock(self, product):
        reserved, fulfilled = 0, 0
        for row in self.db.execute("SELECT state,lines FROM core_orders WHERE state IN ('confirmed','fulfilled')"):
            count = sum(x["quantity"] for x in json.loads(row["lines"]) if x["product_id"] == product.product_id)
            if row["state"] == "confirmed":
                reserved += count
            else:
                fulfilled += count
        deficit = product.stock_total < reserved + fulfilled
        return {"capacity_total": product.stock_total, "reserved": reserved, "fulfilled": fulfilled,
                "available": max(0, product.stock_total - reserved - fulfilled),
                "exception": "INVENTORY_BELOW_COMMITTED_STOCK" if deficit else None}

    def _available(self, product):
        stock = self._stock(product)
        if stock["exception"]:
            raise Refused(stock["exception"])
        return stock["available"]

    @staticmethod
    def _lines(lines):
        if type(lines) is not list or not 1 <= len(lines) <= 25:
            raise Refused("INVALID_LINES")
        for line in lines:
            if (type(line) is not dict or set(line) != {"product_id", "quantity"}
                    or type(line["product_id"]) is not str
                    or type(line["quantity"]) is not int or not 1 <= line["quantity"] <= 1000):
                raise Refused("INVALID_LINES")
        if len({line["product_id"] for line in lines}) != len(lines):
            raise Refused("DUPLICATE_PRODUCT")
        return sorted((dict(line) for line in lines), key=lambda line: line["product_id"])

    def list_products(self):
        catalog = self._products()  # Never perform catalog network I/O under the journal lock.
        with self._transaction():
            return [{"product_id": p.product_id, "name": p.name, "currency": p.currency,
                     "price_minor": p.price_minor, "scale": p.scale,
                     "stock_total": p.stock_total, **self._stock(p)}
                    for p in catalog.values() if p.active]

    def check_stock(self, lines):
        lines = self._lines(lines)
        catalog = self._products()
        with self._transaction():
            result = []
            for line in lines:
                product = catalog.get(line["product_id"])
                if product is None or not product.active:
                    raise Refused("PRODUCT_UNAVAILABLE")
                available = self._available(product)
                result.append({**line, "available": available, "sufficient": available >= line["quantity"]})
            return result

    @staticmethod
    def _view(row):
        return {"order_id": row["id"], "customer_id": row["customer"], "state": row["state"],
                "version": row["version"], "lines": json.loads(row["lines"]),
                "currency": row["currency"], "scale": row["scale"],
                "total_minor": row["total"], "expires_at_epoch": row["expires"]}

    def _order(self, order_id, customer):
        row = self.db.execute("SELECT * FROM core_orders WHERE id=? AND customer=?", (order_id, customer)).fetchone()
        if row is None:
            raise Refused("NOT_FOUND")
        return row

    def _mutation(self, context, action, payload, apply):
        customer, grant = self._grant(context, action)
        channel = grant.customer.channel
        digest = _digest([action, payload])
        with self._transaction():
            old = self.db.execute("SELECT * FROM core_operations WHERE channel=? AND request_id=?",
                                  (channel, context.request_id)).fetchone()
            if old:
                if old["customer"] != customer or old["action"] != action or old["digest"] != digest:
                    raise Refused("CONFLICTING_REPLAY")
                return json.loads(old["result"])
            if grant.role == "customer":
                self.db.execute("INSERT OR IGNORE INTO customers VALUES(?,?,?)",
                                (customer, channel, grant.customer.user_id))
            result = apply(customer, grant)
            result["operation_id"] = "op_" + _digest([self.company, channel, context.request_id])[:24]
            self.db.execute("INSERT INTO core_operations VALUES(?,?,?,?,?,?)",
                            (channel, context.request_id, customer, action, digest, _json(result)))
            return result

    def create_draft_order(self, context, lines):
        lines = self._lines(lines)
        catalog = self._products()
        def apply(customer, grant):
            selected = []
            for line in lines:
                p = catalog.get(line["product_id"])
                if p is None or not p.active:
                    raise Refused("PRODUCT_UNAVAILABLE")
                selected.append({**line, "unit_price_minor": p.price_minor,
                                 "currency": p.currency, "scale": p.scale})
            if len({(p["currency"], p["scale"]) for p in selected}) != 1:
                raise Refused("MIXED_CURRENCY_ORDER")
            order_id = "ord_" + _digest([self.company, grant.customer.channel, context.request_id])[:24]
            self.db.execute("INSERT INTO core_orders VALUES(?,?,'draft',1,?,?,?,?,?)",
                            (order_id, customer, _json(selected), selected[0]["currency"],
                             selected[0]["scale"], sum(x["quantity"] * x["unit_price_minor"] for x in selected),
                             self.clock() + 600))
            return self._view(self._order(order_id, customer))
        return self._mutation(context, "create_draft_order", lines, apply)

    def confirm_order(self, context, order_id, draft_version):
        catalog = self._products()
        def apply(customer, grant):
            row = self._order(order_id, customer)
            if type(draft_version) is not int or row["version"] != draft_version or row["state"] != "draft":
                raise Refused("STALE_DRAFT")
            if (grant.approval is None or grant.approval.order_id != order_id
                    or grant.approval.draft_version != draft_version):
                raise Refused("EXPLICIT_APPROVAL_REQUIRED")
            if self.clock() >= row["expires"]:
                raise Refused("DRAFT_EXPIRED")
            for line in json.loads(row["lines"]):
                p = catalog.get(line["product_id"])
                if (p is None or not p.active or (p.price_minor, p.currency, p.scale)
                        != (line["unit_price_minor"], line["currency"], line["scale"])):
                    raise Refused("REQUOTE_REQUIRED")
                if self._available(p) < line["quantity"]:
                    raise Refused("INSUFFICIENT_STOCK")
            self.db.execute("UPDATE core_orders SET state='confirmed',version=version+1 WHERE id=?", (order_id,))
            return self._view(self._order(order_id, customer))
        return self._mutation(context, "confirm_order", {"order_id": order_id, "version": draft_version}, apply)

    def cancel_order(self, context, order_id, expected_version):
        def apply(customer, _grant):
            row = self._order(order_id, customer)
            if (type(expected_version) is not int or row["version"] != expected_version
                    or row["state"] not in ("draft", "confirmed")):
                raise Refused("INVALID_TRANSITION")
            self.db.execute("UPDATE core_orders SET state='cancelled',version=version+1 WHERE id=?", (order_id,))
            return self._view(self._order(order_id, customer))
        return self._mutation(context, "cancel_order", {"order_id": order_id, "version": expected_version}, apply)

    def fulfill_order(self, context, order_id, expected_version):
        """Admin-domain action, not an eighth MCP customer tool.

        The AuthorityPort must specifically authorize this action for an admin.
        Status polling and its Sheet adapter are separate later increments.
        """
        def apply(_customer, _grant):
            row = self.db.execute("SELECT * FROM core_orders WHERE id=?", (order_id,)).fetchone()
            if row is None:
                raise Refused("NOT_FOUND")
            if type(expected_version) is not int or row["version"] != expected_version or row["state"] != "confirmed":
                raise Refused("INVALID_TRANSITION")
            self.db.execute("UPDATE core_orders SET state='fulfilled',version=version+1 WHERE id=?", (order_id,))
            return self._view(self.db.execute("SELECT * FROM core_orders WHERE id=?", (order_id,)).fetchone())
        return self._mutation(context, "fulfill_order", {"order_id": order_id, "version": expected_version}, apply)

    def order_status(self, context, order_id):
        customer, _ = self._grant(context, "order_status")
        with self._transaction():
            return self._view(self._order(order_id, customer))

    def my_orders(self, context):
        customer, _ = self._grant(context, "my_orders")
        with self._transaction():
            return [self._view(row) for row in self.db.execute(
                "SELECT * FROM core_orders WHERE customer=? ORDER BY id", (customer,))]


    def export_snapshot(self):
        """Internal projection snapshot; never a customer MCP operation."""
        catalog = self._products()
        with self._transaction():
            return {
                "orders": [self._view(row) for row in self.db.execute("SELECT * FROM core_orders ORDER BY id")],
                "customers": [{"customer_id": row["id"], "channel": row["channel"],
                               "user_display": "***" + row["user_id"][-4:]}
                              for row in self.db.execute("SELECT * FROM customers ORDER BY id")],
                "inventory": [{"product_id": p.product_id, **self._stock(p)} for p in catalog.values()],
            }
