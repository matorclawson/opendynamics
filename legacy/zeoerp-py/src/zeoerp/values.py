"""Bounded plain Sheets values and an injected custody-client adapter.

No OAuth, Google SDK, provider credentials, URLs, or environment discovery.
"""
from dataclasses import dataclass
import copy
import re
import threading
import uuid
from typing import Protocol


class ValuesUnavailable(RuntimeError):
    pass


@dataclass(frozen=True)
class WriteResult:
    status: str
    receipt: str | None = None


class ValuesPort(Protocol):
    def read_range(self, range_: str) -> list[list[str | int | float]]: ...
    def append_rows(self, range_: str, rows: list[list], *, key: str) -> WriteResult: ...
    def update_range(self, range_: str, rows: list[list], *, key: str) -> WriteResult: ...


def bounds(value):
    match = re.fullmatch(r"(Products|Orders|Customers)!([A-Z]+)([1-9][0-9]*):([A-Z]+)([1-9][0-9]*)", value)
    if not match:
        raise ValuesUnavailable("INVALID_RANGE")
    sheet, first, row, last, end = match.groups()
    def column(name):
        result = 0
        for char in name:
            result = result * 26 + ord(char) - 64
        return result - 1
    result = sheet, int(row)-1, column(first), int(end), column(last)+1
    if result[3] <= result[1] or result[4] <= result[2]:
        raise ValuesUnavailable("INVALID_RANGE")
    return result


def checked_rows(rows, max_rows, max_columns, max_bytes=None, max_cell_chars=None):
    if (type(rows) is not list or len(rows) > max_rows
            or any(type(row) is not list or len(row) > max_columns for row in rows)
            or any(type(v) not in (str, int, float, bool, type(None)) for row in rows for v in row)):
        raise ValuesUnavailable("INVALID_VALUES")
    if max_cell_chars is not None and any(
            isinstance(value, str) and len(value) > max_cell_chars for row in rows for value in row):
        raise ValuesUnavailable("CELL_TOO_LARGE")
    import json
    try:
        raw = json.dumps(rows, allow_nan=False).encode()
    except ValueError:
        raise ValuesUnavailable("INVALID_VALUES") from None
    if max_bytes is not None and len(raw) > max_bytes:
        raise ValuesUnavailable("VALUES_TOO_LARGE")
    return rows


class InMemoryValues:
    """Synthetic value port. Unknown writes can be applied yet unacknowledged."""
    def __init__(self, tables):
        self.tables = copy.deepcopy(tables)
        self.calls = []
        self.lock = threading.RLock()
        self.write_status = "confirmed"

    def read_range(self, range_):
        sheet, row, col, end, last = bounds(range_)
        with self.lock:
            self.calls.append(("read", range_))
            return copy.deepcopy([line[col:last] for line in self.tables[sheet][row:end]])

    def append_rows(self, range_, rows, *, key):
        sheet, _, col, _, last = bounds(range_)
        checked_rows(rows, 50, last-col, 16384)
        with self.lock:
            self.calls.append(("append", range_, key))
            if self.write_status in ("confirmed", "ambiguous_applied"):
                self.tables[sheet].extend([[""] * col + copy.deepcopy(row) for row in rows])
            return WriteResult("ambiguous" if self.write_status.startswith("ambiguous") else self.write_status)

    def update_range(self, range_, rows, *, key):
        sheet, start, col, end, last = bounds(range_)
        checked_rows(rows, min(50, end-start), last-col, 16384)
        with self.lock:
            self.calls.append(("update", range_, key))
            if self.write_status in ("confirmed", "ambiguous_applied"):
                while len(self.tables[sheet]) < start + len(rows):
                    self.tables[sheet].append([])
                for index, row in enumerate(rows):
                    target = self.tables[sheet][start+index]
                    target.extend([""] * max(0, last-len(target)))
                    target[col:col+len(row)] = copy.deepcopy(row)
            return WriteResult("ambiguous" if self.write_status.startswith("ambiguous") else self.write_status)


class BrokerValues:
    """Use HostedConnectionClient.invoke with its actual request model injected.

    Pass zeo_core.integrations.hosted.client.HostedOperationRequest as
    request_factory and an already-admitted HostedConnectionClient as client.
    Pairing and credential handling belong to that composition, not this adapter.
    Tests inject recording types; they do not prove the live SDK/auth wire.
    """
    def __init__(self, client, request_factory, *, connection_id, spreadsheet_id, expect):
        if (not connection_id or type(spreadsheet_id) is not str or
                not re.fullmatch(r"[A-Za-z0-9_-]{20,100}", spreadsheet_id) or expect is None):
            raise ValuesUnavailable("BOUND_CONNECTION_REQUIRED")
        self.client, self.request_factory = client, request_factory
        self.connection_id, self.spreadsheet_id, self.expect = connection_id, spreadsheet_id, expect

    def _invoke(self, operation, arguments, key):
        request = self.request_factory(connection_id=self.connection_id, operation_id=operation,
            arguments={"spreadsheet_id": self.spreadsheet_id, **arguments},
            idempotency_key=key, expect=self.expect)
        return self.client.invoke(request)

    def read_range(self, range_):
        sheet, start, col, end, last = bounds(range_)
        if (end-start)*(last-col) > 5000:
            raise ValuesUnavailable("READ_TOO_LARGE")
        try:
            response = self._invoke("sheets.read_range", {"range": range_}, "read_"+uuid.uuid4().hex)
            error = getattr(response, "normalized_error", None)
            if (response.status == "failed_safe" and error is not None and
                    getattr(error, "message", None) == "sheets_result_too_large"):
                raise ValuesUnavailable("BROKER_RESULT_TOO_LARGE")
            if response.status != "confirmed" or type(response.result) is not dict:
                raise ValuesUnavailable("READ_NOT_CONFIRMED")
            import json
            if len(json.dumps(response.result, allow_nan=False).encode()) > 256 * 1024:
                raise ValuesUnavailable("RESULT_TOO_LARGE")
            returned = response.result.get("range", "").replace("'", "")
            r_sheet, r_start, r_col, r_end, r_last = bounds(returned)
            if (r_sheet, r_start, r_col) != (sheet, start, col) or r_end > end or r_last > last:
                raise ValuesUnavailable("READ_RANGE_MISMATCH")
            return copy.deepcopy(checked_rows(response.result.get("values"), end-start, last-col))
        except ValuesUnavailable:
            raise
        except Exception:
            raise ValuesUnavailable("BROKER_READ_UNAVAILABLE") from None

    def _write(self, operation, range_, rows, key):
        _, start, col, end, last = bounds(range_)
        checked_rows(rows, min(50, end-start), min(20, last-col), 16384, max_cell_chars=2000)
        if not rows or any(not row for row in rows):
            raise ValuesUnavailable("INVALID_VALUES")
        if not key or len(key) > 200:
            raise ValuesUnavailable("INVALID_EFFECT_KEY")
        argument = "rows" if operation == "sheets.append_rows" else "values"
        try:
            response = self._invoke(operation, {"range": range_, argument: rows}, key)
            status = str(response.status)
            if status not in ("confirmed", "refused", "failed_safe", "ambiguous", "approval_required"):
                return WriteResult("ambiguous")
            receipt = response.receipt or {}
            return WriteResult(status, receipt.get("result_digest"))
        except Exception:
            # A lost write response is not no-write proof and never invites resend.
            return WriteResult("ambiguous")

    def append_rows(self, range_, rows, *, key):
        return self._write("sheets.append_rows", range_, rows, key)

    def update_range(self, range_, rows, *, key):
        return self._write("sheets.update_range", range_, rows, key)
