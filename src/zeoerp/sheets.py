"""Sheets catalog and stable record projections through a plain-value port.

The journal remains authoritative for orders/reservations. Sheet Status is an
admin-owned column. All provider operations run outside SQLite transactions.
"""
from collections import Counter
from contextlib import contextmanager
import copy
import json
import re
import threading
import time
from typing import Callable, TypedDict

from .ordering import Refused, _digest, _json
from .ports import Product
from .values import ValuesPort, ValuesUnavailable

PRODUCTS = ["ProductId", "Name", "Currency", "UnitPriceMinor", "CurrencyScale",
            "CapacityTotal", "Active", "Reserved", "Fulfilled", "Available", "Exception"]
ORDERS = ["OrderId", "CustomerId", "State", "Version", "Currency", "CurrencyScale",
          "TotalMinor", "LinesJson", "ExpiresAtEpoch", "ProjectionKey", "Status"]
CUSTOMERS = ["CustomerId", "Channel", "UserDisplay"]
RANGES = {"Products": "Products!A1:K401", "Orders": "Orders!A1:K401",
          "Customers": "Customers!A1:C1001"}
HEADERS = {"Products": PRODUCTS, "Orders": ORDERS, "Customers": CUSTOMERS}


class ProductIssue(TypedDict):
    row: int
    product_id: str
    code: str


class SheetsBackend:
    def __init__(self, values: ValuesPort, *, company_id, clock=time.monotonic, cache_seconds=10):
        if not 0 <= cache_seconds <= 10:
            raise ValueError("INVALID_CATALOG_TTL")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", company_id):
            raise ValueError("INVALID_COMPANY")
        self.company_id = company_id
        self.values, self.clock, self.cache_seconds = values, clock, cache_seconds
        self.lock = threading.RLock()
        self._loaded_at = None
        self._cached = ()
        self._product_rows: dict[str, tuple[int, list[str | int | float]]] = {}
        self.issues: list[ProductIssue] = []
        self._sync_tables = None
        self._readbacks: list[tuple[str, str, Callable[[], bool], dict[str, str]]] = []

    def invalidate(self):
        with self.lock:
            self._loaded_at = None

    def _fetch_table(self, name):
        rows = self.values.read_range(RANGES[name])
        if not rows or rows[0] != HEADERS[name]:
            raise ValuesUnavailable("SHEET_HEADER_MISMATCH")
        if len(rows) >= (401 if name != "Customers" else 1001):
            raise ValuesUnavailable("SHEET_WINDOW_FULL")
        return rows

    def _table(self, name):
        if self._sync_tables is not None:
            return copy.deepcopy(self._sync_tables[name])
        return self._fetch_table(name)

    @contextmanager
    def _sync_snapshot(self):
        try:
            self._sync_tables = {name: self._fetch_table(name) for name in RANGES}
            self._readbacks = []
            yield
        finally:
            self._sync_tables = None
            self._readbacks = []

    def _finish_readbacks(self, engine):
        errors = set()
        for table in {item[0] for item in self._readbacks}:
            try:
                self._sync_tables[table] = self._fetch_table(table)
            except Exception:
                errors.add(table)
        for table, key, verify, result in self._readbacks:
            try:
                confirmed = table not in errors and verify()
            except Exception:
                confirmed = False
            result["state"] = "confirmed" if confirmed else "held"
            if not confirmed:
                result["reason"] = "READBACK_NOT_VERIFIED"
            with engine._transaction():
                engine.db.execute("UPDATE sheet_effects SET state=? WHERE id=?", (result["state"], key))

    @staticmethod
    def _integer(value, maximum):
        text = str(value)
        if not re.fullmatch(r"0|[1-9][0-9]*", text) or int(text) > maximum:
            raise ValueError("INVALID_INTEGER")
        return int(text)

    def products(self):
        with self.lock:
            now = self.clock()
            if self._loaded_at is not None and now - self._loaded_at < self.cache_seconds:
                return self._cached
            rows = self._table("Products")
            counts = Counter(str(row[0]) for row in rows[1:] if row)
            products, row_map, issues = [], {}, []
            for number, raw in enumerate(rows[1:], 2):
                if not raw or not any(value != "" for value in raw):
                    continue
                row = raw + [""] * (11-len(raw))
                product_id = str(row[0])
                try:
                    if (counts[product_id] != 1 or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", product_id)
                            or type(row[1]) is not str or not 1 <= len(row[1]) <= 200
                            or not re.fullmatch(r"[A-Z]{3}", str(row[2]))
                            or str(row[6]).upper() not in ("TRUE", "FALSE")):
                        raise ValueError("INVALID_PRODUCT")
                    product = Product(product_id, row[1], str(row[2]),
                        self._integer(row[3], 10**12), self._integer(row[4], 4),
                        self._integer(row[5], 10**9), str(row[6]).upper() == "TRUE")
                except (ValueError, TypeError):
                    issues.append({"row": number, "product_id": product_id, "code": "INVALID_PRODUCT"})
                    continue
                products.append(product)
                row_map[product_id] = (number, row[:7])
            self._cached, self._product_rows, self.issues = tuple(products), row_map, issues
            self._loaded_at = now
            return self._cached

    def _record(self, table, identifier):
        found = [(number, row) for number, row in enumerate(self._table(table)[1:], 2)
                 if row and str(row[0]) == identifier]
        if len(found) > 1:
            raise ValuesUnavailable("DUPLICATE_BUSINESS_ID")
        return found[0] if found else None

    @staticmethod
    def _same(actual, expected):
        from decimal import Decimal, InvalidOperation
        if len(actual) < len(expected):
            return False
        for value, wanted in zip(actual, expected):
            if type(wanted) in (int, float):
                try:
                    if Decimal(str(value)) != Decimal(str(wanted)):
                        return False
                except InvalidOperation:
                    return False
            elif str(value) != str(wanted):
                return False
        return True

    @staticmethod
    def _ensure_journal(engine):
        with engine._transaction():
            engine.db.execute("""CREATE TABLE IF NOT EXISTS sheet_effects(
                id TEXT PRIMARY KEY, entity TEXT NOT NULL, payload TEXT NOT NULL,
                state TEXT NOT NULL, provider_status TEXT, receipt TEXT)""")

    def _effect(self, engine, entity, range_, rows, *, append, verify, semantic=None):
        logical = rows if semantic is None else semantic
        payload = _json(logical)
        with engine._transaction():
            latest = engine.db.execute(
                "SELECT id,payload FROM sheet_effects WHERE entity=? ORDER BY rowid DESC LIMIT 1",
                (entity,)).fetchone()
            # A legitimate transition back to an earlier cell value is a NEW
            # intent. Retrying the same latest intent must retain its old key.
            key = (latest["id"] if latest is not None and latest["payload"] == payload else
                   "sheet_" + _digest([entity, logical, latest["id"] if latest else None]))
            pending = engine.db.execute(
                "SELECT * FROM sheet_effects WHERE entity=? AND state!='confirmed'", (entity,)).fetchall()
        # A later record version cannot jump over an unresolved older write.
        if any(row["id"] != key for row in pending):
            return {"entity": entity, "state": "held", "reason": "EARLIER_PROJECTION_UNRESOLVED"}
        if verify():
            with engine._transaction():
                engine.db.execute("INSERT OR IGNORE INTO sheet_effects VALUES(?,?,?,'confirmed',NULL,NULL)",
                                  (key, entity, payload))
                engine.db.execute("UPDATE sheet_effects SET state='confirmed' WHERE id=?", (key,))
            return {"entity": entity, "state": "confirmed"}
        with engine._transaction():
            prior = engine.db.execute("SELECT * FROM sheet_effects WHERE id=?", (key,)).fetchone()
            if prior is not None:
                return {"entity": entity, "state": "held", "reason": "PROJECTION_REQUIRES_RECONCILIATION"}
            if engine.db.execute("SELECT 1 FROM sheet_effects WHERE entity=? AND state!='confirmed'", (entity,)).fetchone():
                return {"entity": entity, "state": "held", "reason": "EARLIER_PROJECTION_UNRESOLVED"}
            engine.db.execute("INSERT INTO sheet_effects VALUES(?,?,?,'inflight',NULL,NULL)",
                              (key, entity, payload))
        status, receipt = "ambiguous", None
        try:
            method = self.values.append_rows if append else self.values.update_range
            outcome = method(range_, rows, key=key)
            status, receipt = outcome.status, outcome.receipt
            state = "pending_readback" if status == "confirmed" else "held"
        except Exception:
            state = "held"
        with engine._transaction():
            engine.db.execute("UPDATE sheet_effects SET state=?,provider_status=?,receipt=? WHERE id=?",
                              (state, status, receipt, key))
        result = {"entity": entity, "state": state}
        if state == "pending_readback":
            self._readbacks.append((range_.split("!")[0], key, verify, result))
        return result

    def _publish_record(self, engine, table, identifier, owned):
        found = self._record(table, identifier)
        last = "J" if table == "Orders" else "C"
        if found:
            row_number, existing = found
            if table == "Orders":
                try:
                    version = int(existing[3])
                except (ValueError, IndexError):
                    raise ValuesUnavailable("INVALID_ORDER_VERSION") from None
                if version > int(owned[3]) or (version == int(owned[3]) and not self._same(existing, owned)):
                    raise ValuesUnavailable("ORDER_ROW_TAMPERED_OR_NEWER")
            range_ = f"{table}!A{row_number}:{last}{row_number}"
        else:
            if len(self._table(table)) >= (400 if table == "Orders" else 1000):
                raise ValuesUnavailable("SHEET_WINDOW_FULL")
            range_ = f"{table}!A1:{'K' if table == 'Orders' else 'C'}400"
        def verify():
            current = self._record(table, identifier)
            return current is not None and self._same(current[1], owned)
        rows = [owned + ([""] if table == "Orders" and not found else [])]
        return self._effect(engine, table+":"+identifier, range_, rows, append=found is None, verify=verify, semantic=[owned])

    def sync(self, engine):
        """Project a consistent local snapshot. Not an admin Status poller."""
        if engine.company != self.company_id:
            raise Refused("WRONG_COMPANY_BACKEND")
        with self.lock, self._sync_snapshot():
            self._ensure_journal(engine)
            self.invalidate()
            snapshot = engine.export_snapshot()  # Its catalog I/O precedes BEGIN.
            results = []
            for customer in snapshot["customers"]:
                results.append(self._publish_record(engine, "Customers", customer["customer_id"],
                    [customer["customer_id"], customer["channel"], customer["user_display"]]))
            for order in snapshot["orders"]:
                owned = [order["order_id"], order["customer_id"], order["state"], order["version"],
                         order["currency"], order["scale"], order["total_minor"], _json(order["lines"]),
                         order["expires_at_epoch"], _digest(order)]
                results.append(self._publish_record(engine, "Orders", order["order_id"], owned))
            for stock in snapshot["inventory"]:
                product_id = stock["product_id"]
                found = self._record("Products", product_id)
                if found is None or not self._same(found[1], self._product_rows[product_id][1]):
                    raise ValuesUnavailable("CATALOG_CHANGED_DURING_PROJECTION")
                number = found[0]
                owned = [stock["reserved"], stock["fulfilled"], stock["available"], stock["exception"] or ""]
                def verify(product_id=product_id, owned=owned):
                    row = self._record("Products", product_id)
                    return row is not None and self._same((row[1]+[""]*11)[7:11], owned)
                results.append(self._effect(engine, "Products:"+product_id,
                    f"Products!H{number}:K{number}", [owned], append=False, verify=verify))
            for issue in self.issues:
                # No fabricated capacity/price for bad rows; only derived unavailable and exception.
                number = issue["row"]
                owned = [0, issue["code"]]
                def verify(number=number, owned=owned):
                    rows = self._table("Products")
                    return len(rows) >= number and self._same((rows[number-1]+[""]*11)[9:11], owned)
                results.append(self._effect(engine, "ProductIssue:"+str(number),
                    f"Products!J{number}:K{number}", [owned], append=False, verify=verify))
            self._finish_readbacks(engine)
            with engine._transaction():
                unresolved = engine.db.execute("SELECT DISTINCT entity FROM sheet_effects WHERE state!='confirmed'").fetchall()
            reported = {item["entity"] for item in results}
            results.extend({"entity": row["entity"], "state": "held", "reason": "RETAINED_PROJECTION_EXCEPTION"}
                           for row in unresolved if row["entity"] not in reported)
            return results
